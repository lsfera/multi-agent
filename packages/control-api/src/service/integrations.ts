import {
  chooseOperations,
  decodeIntegration,
  draftTools,
  type InvalidOpenApi,
  readOpenApi,
  shapeTool,
  Slug
} from "@agent-platform/arc-mcp"
import { ClassificationSchema } from "@agent-platform/arc-runtime"
import type { TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import type { ApiIntegration, ApiPreview, IntegrationsView, User } from "../domain/types"
import { integrationVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore } from "../store/store"
import {
  allowed,
  DataSourcesTag,
  keepVersion,
  parse,
  PluginsTag,
  reconcileSchedules,
  require_,
  ScopesTag,
  store,
  tenantSources
} from "./index"

// REST APIs an administrator turns into tools: read the OpenAPI document, keep only the chosen operations. Nothing here
// calls the API: a worker serves a saved integration to the agents that name its tools.

const ref = (user: User, id: string): ResourceRef => ({ type: "Integration", id, tenant: user.tenant })

const invalid = <A, R>(e: Effect.Effect<A, InvalidOpenApi, R>) =>
  Effect.mapError(e, (x) => new BadRequest({ reason: x.reason }))

const keysOf = (tenant: TenantId) =>
  Effect.map(
    ScopesTag,
    (s) => Object.entries(s.tenants[tenant]?.apiKeys ?? {}).map(([secret, hosts]) => ({ secret, hosts }))
  )

const permitted = (keys: IntegrationsView["keys"], secret: string, host: string) =>
  keys.some((k) => k.secret === secret && k.hosts.includes(host))

export const listIntegrations = Effect.fn("api.listIntegrations")(function*(user: User) {
  yield* require_(user, "integrations/read", ref(user, "-"))
  const keys = yield* keysOf(user.tenant)
  const saved = yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))
  return {
    integrations: saved.map((i) => ({
      ...i,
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

const CreateBody = Schema.Struct({
  id: Slug,
  baseUrl: Schema.String,
  document: Schema.Unknown,
  /** The operations to offer, and what the administrator says about each. Everything else is left out. */
  operations: Schema.Array(Schema.Struct({
    id: Schema.String,
    description: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
    classification: ClassificationSchema,
    /** For a write: the parameter holding the money at stake. */
    amountParam: Schema.optional(Schema.String),
    /** The body values offered to the agent, each under a flat name. Absent: the body's top level values. */
    arguments: Schema.optional(
      Schema.Array(Schema.Struct({
        field: Schema.String,
        name: Schema.String,
        description: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(500))),
        required: Schema.optional(Schema.Boolean),
        scale: Schema.optional(Schema.Literals([10, 100, 1000]))
      })).check(Schema.isMaxLength(40))
    ),
    /** Values sent on every call and never offered to the agent. */
    fixed: Schema.optional(
      Schema.Array(Schema.Struct({
        field: Schema.String,
        value: Schema.Union([Schema.String.check(Schema.isMaxLength(2000)), Schema.Number, Schema.Boolean])
      })).check(Schema.isMaxLength(40))
    ),
    /** The fields of the answer the agent is given. */
    keep: Schema.optional(Schema.Array(Schema.String))
  })),
  subscription: Schema.optional(Schema.Struct({
    header: Schema.String,
    secret: Schema.String,
    scheme: Schema.optional(Schema.Literals(["bearer", "basic"]))
  }))
})

/** The address in one canonical form, so what is checked is what is later called. Credentials in it would be stored. */
const addressOf = (raw: string) => {
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined
  if (url.username || url.password || url.search || url.hash) return undefined
  return { base: url.origin + url.pathname.replace(/\/+$/, ""), host: url.hostname }
}

/** The tools a request asks for: what is saved, apart from who saved it and when. */
const definitionOf = Effect.fnUntraced(function*(q: typeof CreateBody.Type, baseUrl: string) {
  const api = yield* invalid(readOpenApi(q.document))
  const chosen = yield* invalid(chooseOperations(api, { only: q.operations.map((o) => o.id) }))
  const said = new Map(q.operations.map((o) => [o.id, o]))
  // Paths, methods and parameters come from the document; the description, the sensitivity, which value is money, what
  // the agent is offered and what is fixed are the administrator's.
  const tools = yield* Effect.forEach(draftTools(q.id, api, chosen), (t) => {
    const choice = said.get(t.operationId)
    const operation = api.operations.find((o) => o.id === t.operationId)
    if (!choice || !operation) return Effect.fail(new BadRequest({ reason: `${t.operationId} was not chosen` }))
    const { amountParam, classification, description } = choice
    const shaped = shapeTool(t, operation, {
      ...(choice.arguments ? { arguments: choice.arguments } : {}),
      ...(choice.fixed ? { fixed: choice.fixed } : {}),
      ...(choice.keep ? { keep: choice.keep } : {})
    })
    if (typeof shaped === "string") return Effect.fail(new BadRequest({ reason: shaped }))
    return Effect.succeed({ ...shaped, description, classification, ...(amountParam ? { amountParam } : {}) })
  })
  const subscription = q.subscription && {
    header: q.subscription.header,
    ...(q.subscription.scheme ? { scheme: q.subscription.scheme } : {})
  }
  const definition = yield* invalid(decodeIntegration({
    id: q.id,
    baseUrl,
    ...(subscription ? { subscription } : {}),
    tools
  }))
  return { title: api.title.slice(0, 100), definition }
})

/**
 * What saving this request would offer, without saving it or asking who may: for a tool that has to tell whether what
 * is saved is still what it wants.
 */
export const draftIntegration = Effect.fn("api.draftIntegration")(function*(body: unknown) {
  const q = yield* parse(CreateBody, body)
  const address = addressOf(q.baseUrl)
  if (!address) {
    return yield* Effect.fail(new BadRequest({ reason: "the base URL must be a plain http or https address" }))
  }
  return (yield* definitionOf(q, address.base)).definition
})

const audit = (user: User, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendAudit({ runId: "-", ts, step: "integration", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

export const createIntegration = Effect.fn("api.createIntegration")(function*(user: User, body: unknown) {
  yield* require_(user, "integrations/write", ref(user, "-"))
  const q = yield* parse(CreateBody, body)
  // A release holds each source of an agent's tools under its id, so an integration cannot take the id of a catalog
  // server or a data source.
  if ((yield* PluginsTag).list().some((p) => p.id === q.id)) {
    return yield* Effect.fail(new Conflict({ reason: "a catalog server already has this id" }))
  }
  if ((yield* DataSourcesTag).list().some((d) => d.id === q.id)) {
    return yield* Effect.fail(new Conflict({ reason: "a data source already has this id" }))
  }
  const address = addressOf(q.baseUrl)
  if (!address) {
    return yield* Effect.fail(new BadRequest({ reason: "the base URL must be a plain http or https address" }))
  }
  if (q.subscription && !permitted(yield* keysOf(user.tenant), q.subscription.secret, address.host)) {
    return yield* Effect.fail(new BadRequest({ reason: `this secret may not be sent to ${address.host}` }))
  }
  const { title, definition } = yield* definitionOf(q, address.base)
  const at = yield* nowIso
  const saved: ApiIntegration = {
    tenant: user.tenant,
    id: definition.id,
    title,
    baseUrl: definition.baseUrl,
    ...(q.subscription ? { subscription: q.subscription } : {}),
    tools: definition.tools,
    createdBy: user.id,
    createdAt: at
  }
  // A name another source offers would be offered twice, and no agent could use it.
  const offered = (yield* tenantSources(user.tenant)).flatMap((s) => s.tools.map((t) => ({ name: t.name, by: s })))
  const twice = offered.find((o) => o.by.id !== saved.id && saved.tools.some((t) => t.name === o.name))
  if (twice) {
    return yield* Effect.fail(
      new Conflict({ reason: `${twice.name} is offered by ${twice.by.kind} ${twice.by.id} already` })
    )
  }
  const taken = new Conflict({ reason: "an integration with this id already exists" })
  // Looked up first, so the history of a name holds only what was saved under it.
  if ((yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))).some((i) => i.id === saved.id)) {
    return yield* Effect.fail(taken)
  }
  yield* keepVersion(user.tenant, user.id, integrationVersion(saved))
  if (!(yield* store((s: DefinitionStore) => s.insertIntegration(saved)))) return yield* Effect.fail(taken)
  const key = q.subscription ? `key ${q.subscription.secret}` : "no key"
  yield* audit(user, `${saved.id} created (${definition.tools.length} operations of ${address.host}, ${key})`, at)
  yield* reconcileSchedules // a job whose API changed is out of the catalog until admitted again
  return { ok: true }
})

export const deleteIntegration = Effect.fn("api.deleteIntegration")(function*(user: User, id: string) {
  yield* require_(user, "integrations/write", ref(user, id))
  const saved = yield* store((s: DefinitionStore) => s.listIntegrations(user.tenant))
  if (!saved.some((i) => i.id === id)) return yield* Effect.fail(new NotFound())
  yield* store((s: DefinitionStore) => s.deleteIntegration(user.tenant, id))
  yield* audit(user, `${id} deleted`, yield* nowIso)
  yield* reconcileSchedules
  return { ok: true }
})
