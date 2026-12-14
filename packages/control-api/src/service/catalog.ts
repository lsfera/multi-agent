import { type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../authz"
import { nowIso } from "../clock"
import { BadRequest, Conflict, NotFound } from "../errors"
import { resolve } from "../scopes"
import type { Grant, PluginView, User } from "../types"
import { allowed, filterAllowed, parse, PluginsTag, require_, ScopesTag, store } from "./core"

const pluginRef = (user: User, id: string): ResourceRef => ({ type: "Plugin", id, tenant: user.tenant })

const grantsOf = (tenant: TenantId) =>
  Effect.map(store((s) => s.listGrants()), (all) => all.filter((g) => g.tenant === tenant))

export const listPlugins = Effect.fn("api.listPlugins")(function*(user: User) {
  const catalog = (yield* PluginsTag).list()
  const grants = yield* grantsOf(user.tenant)
  const agents = yield* store((s) => s.listAgents(user.tenant))
  const visible = yield* filterAllowed([...catalog], (p) => allowed(user, "plugins/read", pluginRef(user, p.id)))
  return yield* Effect.forEach(visible, (p) => Effect.gen(function*() {
    const grant = grants.find((g) => g.serverId === p.id)
    const names = new Set(p.tools.map((t) => t.name))
    return {
      ...p,
      ...(grant ? { grant } : {}),
      stale: grant !== undefined && grant.entryHash !== p.hash,
      usedBy: agents.filter((a) => a.tools.some((t) => names.has(t.name))).map((a) => a.id),
      canGrant: yield* allowed(user, "plugins/grant", pluginRef(user, p.id))
    } satisfies PluginView
  }))
})

const ownPlugin = (user: User, id: string) => Effect.gen(function*() {
  const found = (yield* PluginsTag).list().find((p) => p.id === id)
  if (!found) return yield* Effect.fail(new NotFound())
  yield* require_(user, "plugins/read", pluginRef(user, id))
  return found
})

const auditPlugin = (user: User, what: string, ts: string) =>
  store((s) => s.appendAudit({ runId: "-", ts, step: "plugin", outcome: `${user.tenant} ${what} by ${user.id}` }))

const GrantBody = Schema.Struct({
  entryHash: Schema.String,
  tools: Schema.Array(Schema.String),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(500))
})

export const grantPlugin = Effect.fn("api.grantPlugin")(function*(user: User, id: string, body: unknown) {
  const plugin = yield* ownPlugin(user, id)
  yield* require_(user, "plugins/grant", pluginRef(user, id))
  const { entryHash, tools, reason } = yield* parse(GrantBody, body)
  if (entryHash !== plugin.hash) {
    return yield* Effect.fail(new Conflict({ reason: "the catalog entry changed since you reviewed it" }))
  }
  const names = new Set(plugin.tools.map((t) => t.name))
  if (tools.length === 0 || tools.some((t) => !names.has(t))) {
    return yield* Effect.fail(new BadRequest({ reason: "choose at least one of the entry's tools" }))
  }
  const scopes = yield* ScopesTag
  const bindings = yield* store((s) => s.listBindings(user.tenant))
  const unbound = plugin.secrets.find((x) => !resolve(scopes, bindings, { tenant: user.tenant }, x.slot).effective)
  if (unbound) return yield* Effect.fail(new BadRequest({ reason: `bind a secret for ${unbound.slot} first` }))
  const previous = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  const at = yield* nowIso
  const grant: Grant = {
    tenant: user.tenant,
    serverId: id,
    entryHash,
    tools: [...new Set(tools)],
    reason,
    grantedBy: user.id,
    grantedAt: at,
    desired: "installed",
    revision: (previous?.revision ?? 0) + 1,
    phase: "pending",
    steps: [],
    updatedAt: at
  }
  yield* store((s) => s.putGrant(grant))
  yield* auditPlugin(user, `${id} ${plugin.version} granted (${grant.tools.join(",")}): ${reason}`, at)
  return { ok: true }
})

export const removePlugin = Effect.fn("api.removePlugin")(function*(user: User, id: string) {
  yield* ownPlugin(user, id)
  yield* require_(user, "plugins/grant", pluginRef(user, id))
  const grant = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  if (!grant) return yield* Effect.fail(new NotFound())
  const at = yield* nowIso
  const { detail: _, healthy: __, ...kept } = grant
  yield* store((s) =>
    s.putGrant({
      ...kept,
      desired: "removed",
      revision: grant.revision + 1,
      phase: "pending",
      steps: [],
      updatedAt: at
    })
  )
  yield* auditPlugin(user, `${id} removal requested`, at)
  return { ok: true }
})

const TryBody = Schema.Struct({
  tool: Schema.String,
  args: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
})

export const tryPlugin = Effect.fn("api.tryPlugin")(function*(user: User, id: string, body: unknown) {
  const plugin = yield* ownPlugin(user, id)
  yield* require_(user, "plugins/try", pluginRef(user, id))
  const { tool, args } = yield* parse(TryBody, body)
  const grant = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  if (!grant || grant.desired !== "installed" || grant.phase !== "ready" || !grant.url) {
    return yield* Effect.fail(new Conflict({ reason: "the server is not installed" }))
  }
  if (grant.entryHash !== plugin.hash || !grant.tools.includes(tool)) {
    return yield* Effect.fail(new Conflict({ reason: "this tool is not granted" }))
  }
  const catalog = yield* PluginsTag
  const result = yield* catalog.call({ serverId: id, url: grant.url, tenant: user.tenant, tool, args })
  // The tool name only: arguments and results are payload.
  yield* auditPlugin(user, `${id} tried ${tool}`, yield* nowIso)
  return { result }
})

/** For a worker: the servers it may connect to for its tenant. */
export const workerGrants = Effect.fn("api.workerGrants")((tenant: TenantId) =>
  Effect.map(
    grantsOf(tenant),
    (grants) =>
      grants.flatMap((g) =>
        g.desired === "installed" && g.phase === "ready" && g.url
          ? [{ serverId: g.serverId, entryHash: g.entryHash, tools: g.tools, url: g.url }]
          : []
      )
  )
)

/** For the installer: every grant, to install, remove or check. */
export const installerGrants = store((s) => s.listGrants()).pipe(Effect.withSpan("api.installerGrants"))

const ReportBody = Schema.Struct({
  tenant: TenantIdSchema,
  serverId: Schema.String,
  revision: Schema.Number,
  phase: Schema.Literals(["installing", "ready", "failed", "removed"]),
  steps: Schema.Array(Schema.String),
  detail: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  healthy: Schema.optional(Schema.Boolean)
})

/** Progress from the installer. A report about a decision that has since been replaced is refused. */
export const installerReport = Effect.fn("api.installerReport")(function*(body: unknown) {
  const r = yield* parse(ReportBody, body)
  const grant = (yield* grantsOf(r.tenant)).find((g) => g.serverId === r.serverId)
  const superseded = () => Effect.fail(new Conflict({ reason: "superseded" }))
  if (!grant || grant.revision !== r.revision) return yield* superseded()
  if (r.phase === "removed") {
    if (grant.desired !== "removed") return yield* superseded()
    yield* store((s) => s.deleteGrant(grant))
    return { ok: true }
  }
  const phase = r.phase
  const at = yield* nowIso
  const { detail: _, healthy: __, ...kept } = grant
  const won = yield* store((s) =>
    s.updateGrant({
      ...kept,
      phase,
      steps: [...r.steps],
      updatedAt: at,
      ...(r.detail ? { detail: r.detail.slice(0, 500) } : {}),
      ...(r.url ? { url: r.url } : {}),
      ...(r.healthy !== undefined ? { healthy: r.healthy } : {})
    })
  )
  return won ? { ok: true } : yield* superseded()
})
