import { readOpenApi } from "@agent-platform/arc-mcp"
import type { TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import { draftRequest, IntegrationRequestSchema, invalid, requestAddress } from "../domain/integration-request"
import type { ApiIntegration, ApiPreview, IntegrationsView, User } from "../domain/types"
import { integrationVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore } from "../store/store"
import { offeredElsewhere, partOfPack, requireNotOfPack, reviewedId } from "./checks"
import {
  allowed,
  DataSourcesTag,
  keepVersion,
  oneAtATime,
  parse,
  PluginsTag,
  require_,
  ScopesTag,
  store,
  tenantSources,
  thenSchedules
} from "./index"

// REST APIs an administrator turns into tools: read the OpenAPI document, keep only the chosen operations. Nothing here
// calls the API: a worker serves a saved integration to the agents that name its tools.

const ref = (user: User, id: string): ResourceRef => ({ type: "Integration", id, tenant: user.tenant })

export const keysOf = (tenant: TenantId) =>
  Effect.map(
    ScopesTag,
    (s) => Object.entries(s.tenants[tenant]?.apiKeys ?? {}).map(([secret, hosts]) => ({ secret, hosts }))
  )

export const permitted = (keys: IntegrationsView["keys"], secret: string, host: string) =>
  keys.some((k) => k.secret === secret && k.hosts.includes(host))

export const listIntegrations = Effect.fn("api.listIntegrations")(function*(user: User) {
  yield* require_(user, "integrations/read", ref(user, "-"))
  const keys = yield* keysOf(user.tenant)
  const saved = yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))
  const ofPack = yield* partOfPack(user.tenant)
  return {
    integrations: saved.map((i) => ({
      ...i,
      ...ofPack("integration", i.id),
      version: integrationVersion(i).hash,
      keyPermitted: !i.subscription || permitted(keys, i.subscription.secret, new URL(i.baseUrl).hostname)
    })),
    canCreate: yield* allowed(user, "integrations/write", ref(user, "-")),
    keys
  } satisfies IntegrationsView
})

/**
 * For a worker: its tenant's saved integrations. A key that may no longer be sent to the host is reported as such, and
 * the worker must not send it.
 */
export const workerIntegrations = Effect.fn("api.workerIntegrations")(function*(tenant: TenantId) {
  const keys = yield* keysOf(tenant)
  return (yield* store((s: DefinitionStore) => s.listIntegrations(tenant))).map((i) => ({
    ...i,
    version: integrationVersion(i).hash,
    keyPermitted: !i.subscription || permitted(keys, i.subscription.secret, new URL(i.baseUrl).hostname)
  }))
})

const PreviewBody = Schema.Struct({ document: Schema.Unknown })

export const previewIntegration = Effect.fn("api.previewIntegration")(function*(user: User, body: unknown) {
  yield* require_(user, "integrations/write", ref(user, "-"))
  const { document } = yield* parse(PreviewBody, body)
  return (yield* invalid(readOpenApi(document))) satisfies ApiPreview
})

/**
 * What saving this request would offer, without saving it or asking who may: for a tool that has to tell whether what
 * is saved is still what it wants.
 */
export const draftIntegration = Effect.fn("api.draftIntegration")(function*(body: unknown) {
  return (yield* draftRequest(yield* parse(IntegrationRequestSchema, body))).definition
})

const audit = (user: User, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, { ts, step: "integration", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

export const createIntegration = Effect.fn("api.createIntegration")(
  function*(user: User, body: unknown) {
    yield* require_(user, "integrations/write", ref(user, "-"))
    const q = yield* parse(IntegrationRequestSchema, body)
    const reviewed = reviewedId(q.id, yield* PluginsTag, yield* DataSourcesTag)
    if (reviewed) return yield* Effect.fail(new Conflict({ reason: reviewed }))
    const address = yield* requestAddress(q)
    if (q.subscription && !permitted(yield* keysOf(user.tenant), q.subscription.secret, address.host)) {
      return yield* Effect.fail(new BadRequest({ reason: `this secret may not be sent to ${address.host}` }))
    }
    const { definition: _, ...draft } = yield* draftRequest(q)
    const at = yield* nowIso
    const saved: ApiIntegration = { tenant: user.tenant, ...draft, createdBy: user.id, createdAt: at }
    const twice = offeredElsewhere(yield* tenantSources(user.tenant), saved)[0]
    if (twice) return yield* Effect.fail(new Conflict({ reason: twice }))
    const taken = new Conflict({ reason: "an integration with this id already exists" })
    // Looked up first, so the history of a name holds only what was saved under it.
    if ((yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))).some((i) => i.id === saved.id)) {
      return yield* Effect.fail(taken)
    }
    yield* keepVersion(user.tenant, user.id, integrationVersion(saved))
    if (!(yield* store((s: DefinitionStore) => s.insertIntegration(saved)))) return yield* Effect.fail(taken)
    const key = q.subscription ? `key ${q.subscription.secret}` : "no key"
    yield* audit(user, `${saved.id} created (${saved.tools.length} operations of ${address.host}, ${key})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
) // a job whose API changed is out of the catalog until admitted again

export const deleteIntegration = Effect.fn("api.deleteIntegration")(
  function*(user: User, id: string) {
    yield* require_(user, "integrations/write", ref(user, id))
    const saved = yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))
    if (!saved.some((i) => i.id === id)) return yield* Effect.fail(new NotFound())
    yield* requireNotOfPack(user.tenant, "integration", id)
    yield* store((s: DefinitionStore) => s.deleteIntegration(user.tenant, id))
    yield* audit(user, `${id} deleted`, yield* nowIso)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)
