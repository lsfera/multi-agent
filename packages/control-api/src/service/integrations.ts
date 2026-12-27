import { isWrite, readOpenApi } from "@agent-platform/arc-mcp"
import { type TenantId, TryOperationSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import {
  draftRequest,
  IntegrationChangeSchema,
  type IntegrationRequest,
  IntegrationRequestSchema,
  invalid,
  requestAddress,
  rewordedRequest
} from "../domain/integration-request"
import type { ApiIntegration, ApiPreview, ApiTool, IntegrationsView, User } from "../domain/types"
import { integrationVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore } from "../store/store"
import {
  holdings,
  newlyBroken,
  offeredElsewhere,
  partOfPack,
  requireNotOfPack,
  reviewedId,
  usersOf,
  worldOf
} from "./checks"
import {
  allowed,
  ControllerTag,
  DataSourcesTag,
  keepVersion,
  oneAtATime,
  parse,
  PluginsTag,
  require_,
  ScopesTag,
  store,
  tenantJobs,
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
  const held = yield* holdings(user.tenant)
  const ofPack = yield* partOfPack(user.tenant)
  return {
    integrations: held.inputs.integrations.map((i) => ({
      ...i,
      ...ofPack("integration", i.id),
      usedBy: usersOf(held, (a) => i.tools.some((t) => a.tools.includes(t.name))),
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

/** The address a request asks for, once its key may be sent there. */
const permittedAddress = Effect.fnUntraced(function*(
  tenant: TenantId,
  q: Pick<IntegrationRequest, "baseUrl" | "subscription">
) {
  const address = yield* requestAddress(q)
  if (q.subscription && !permitted(yield* keysOf(tenant), q.subscription.secret, address.host)) {
    return yield* Effect.fail(new BadRequest({ reason: `this secret may not be sent to ${address.host}` }))
  }
  return address
})

/** For the audit: how much it offers, of what, with which key. */
const described = (i: Pick<ApiIntegration, "tools" | "subscription">, host: string) =>
  `${i.tools.length} operations of ${host}, ${i.subscription ? `key ${i.subscription.secret}` : "no key"}`

export const createIntegration = Effect.fn("api.createIntegration")(
  function*(user: User, body: unknown) {
    yield* require_(user, "integrations/write", ref(user, "-"))
    const q = yield* parse(IntegrationRequestSchema, body)
    const reviewed = reviewedId(q.id, yield* PluginsTag, yield* DataSourcesTag)
    if (reviewed) return yield* Effect.fail(new Conflict({ reason: reviewed }))
    const address = yield* permittedAddress(user.tenant, q)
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
    yield* audit(user, `${saved.id} created (${described(saved, address.host)})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
) // a job whose API changed is out of the catalog until admitted again

/**
 * Changes one in place, under its name: agents go on naming its tools, and jobs whose agents do have to be admitted
 * again, as after any change of what their agent is made of. What an agent uses cannot be taken from it here.
 */
export const updateIntegration = Effect.fn("api.updateIntegration")(
  function*(user: User, id: string, body: unknown) {
    yield* require_(user, "integrations/write", ref(user, id))
    const q = yield* parse(IntegrationChangeSchema, body)
    if (q.id !== id) {
      return yield* Effect.fail(new BadRequest({ reason: "the id cannot change: make a new integration instead" }))
    }
    const now = yield* holdings(user.tenant)
    const saved = now.inputs.integrations.find((i) => i.id === id)
    if (!saved) return yield* Effect.fail(new NotFound())
    const address = yield* permittedAddress(user.tenant, q)
    const { definition: _, ...draft } = yield* (
      q.document === undefined ? rewordedRequest(q, saved) : draftRequest({ ...q, document: q.document })
    )
    const at = yield* nowIso
    const { createdAt, createdBy, tenant } = saved
    const next: ApiIntegration = { tenant, ...draft, createdBy, createdAt, updatedBy: user.id, updatedAt: at }
    const version = integrationVersion(next)
    if (version.hash === integrationVersion(saved).hash && next.title === saved.title) return { ok: true }
    yield* requireNotOfPack(user.tenant, "integration", id)
    const before = worldOf(user.tenant, now)
    const then = worldOf(user.tenant, {
      ...now,
      inputs: { ...now.inputs, integrations: now.inputs.integrations.map((i) => i.id === id ? next : i) }
    })
    const [stands] = [
      ...offeredElsewhere(before.sources, next),
      ...newlyBroken(before, then, now, yield* tenantJobs(user.tenant)).map((b) => b.reason)
    ]
    if (stands) return yield* Effect.fail(new Conflict({ reason: stands }))
    yield* keepVersion(user.tenant, user.id, version)
    if (!(yield* store((s: DefinitionStore) => s.updateIntegration(next)))) return yield* Effect.fail(new NotFound())
    yield* audit(user, `${id} changed (${described(next, address.host)})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

const TryBody = Schema.Struct({ tool: Schema.String, args: TryOperationSchema.fields.args })
type TryArgs = typeof TryBody.Type["args"]

/** Why an operation cannot be asked with these values, for whoever typed them; nothing when it can. */
const valueProblem = ({ name, parameters }: ApiTool, args: TryArgs) => {
  const stranger = Object.keys(args).find((a) => !parameters.some((p) => p.name === a))
  if (stranger !== undefined) return `${name} takes no ${stranger}`
  for (const p of parameters) {
    const value = Object.hasOwn(args, p.name) ? args[p.name] : undefined
    if (value === undefined || value === "") {
      if (p.required) return `${p.name} is needed`
      continue
    }
    if (p.type === "integer" ? !Number.isInteger(value) : typeof value !== p.type) {
      return `${p.name} must be ${p.type === "integer" ? "a whole number" : `a ${p.type}`}`
    }
    if (p.enum && !p.enum.includes(String(value))) return `${p.name} must be one of ${p.enum.join(", ")}`
  }
}

/**
 * One call of a saved API by hand, as an agent would make it: a worker of the tenant makes it, as only a worker reaches
 * the tenant's systems and has its keys. There is no policy check and no approval, so it is for reads only.
 */
export const tryIntegration = Effect.fn("api.tryIntegration")(function*(user: User, id: string, body: unknown) {
  yield* require_(user, "integrations/try", ref(user, id))
  const { args, tool: name } = yield* parse(TryBody, body)
  const saved = (yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))).find((i) => i.id === id)
  const tool = saved?.tools.find((t) => t.name === name)
  if (!saved || !tool) return yield* Effect.fail(new NotFound())
  if (isWrite(tool.method)) {
    return yield* Effect.fail(new Conflict({ reason: "an operation that changes something cannot be tried by hand" }))
  }
  const wrong = valueProblem(tool, args)
  if (wrong) return yield* Effect.fail(new BadRequest({ reason: wrong }))
  // Said before it is made: the call uses the organization's key. The name only, as the values are payload.
  yield* audit(user, `${id} tried ${name}`, yield* nowIso)
  const controller = yield* ControllerTag
  return yield* controller.tryOperation({
    tenant: user.tenant,
    integration: id,
    version: integrationVersion(saved).hash,
    tool: name,
    args: Object.fromEntries(Object.entries(args).filter(([, value]) => value !== ""))
  })
})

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
