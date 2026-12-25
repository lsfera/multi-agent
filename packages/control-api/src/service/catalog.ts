import { HostServerSchema, type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import { grantsAsInstalled, isGone, whereItIs } from "../domain/installs"
import { resolve } from "../domain/scopes"
import type { Grant, PluginView, User } from "../domain/types"
import type { AuditStore, ConfigStore, DefinitionStore, MoveStore } from "../store/store"
import { allowed, filterAllowed, oneAtATime, parse, PluginsTag, require_, ScopesTag, store } from "./core"
import { grantsOf, readGrants } from "./grants"
import { withinTenant } from "./ingest"
import { reconcileSchedules, thenSchedules } from "./jobs"
import { tenantSources } from "./sources"

const pluginRef = (user: User, id: string): ResourceRef => ({ type: "Plugin", id, tenant: user.tenant })

export const listPlugins = Effect.fn("api.listPlugins")(function*(user: User) {
  const catalog = (yield* PluginsTag).list()
  const grants = yield* grantsOf(user.tenant)
  const agents = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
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
  store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, { ts, step: "plugin", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

const GrantBody = Schema.Struct({
  entryHash: Schema.String,
  tools: Schema.Array(Schema.String),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(500))
})

export const grantPlugin = Effect.fn("api.grantPlugin")(
  function*(user: User, id: string, body: unknown) {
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
    // A name another source offers would be offered twice, and no agent could use it.
    const offered = (yield* tenantSources(user.tenant)).flatMap((s) => s.tools.map((t) => ({ name: t.name, by: s })))
    const twice = offered.find((o) => !(o.by.kind === "catalog" && o.by.id === id) && tools.includes(o.name))
    if (twice) {
      return yield* Effect.fail(
        new Conflict({ reason: `${twice.name} is offered by ${twice.by.kind} ${twice.by.id} already` })
      )
    }
    const scopes = yield* ScopesTag
    const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
    const unbound = plugin.secrets.find((x) => !resolve(scopes, bindings, { tenant: user.tenant }, x.slot).effective)
    if (unbound) return yield* Effect.fail(new BadRequest({ reason: `bind a secret for ${unbound.slot} first` }))
    const previous = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
    // An entry that turned from installed to hosted: its container goes through the installer first, or it would be left
    // running with the tenant's secrets.
    if (plugin.hosted && previous && !previous.hosted) {
      return yield* Effect.fail(
        new Conflict({ reason: "remove the installed server first: its container is still there" })
      )
    }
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
      // A hosted server has nothing to install: it is ready at the address its reviewed entry gives.
      ...(plugin.hosted
        ? { phase: "ready", steps: ["hosted: nothing to install"], url: plugin.hosted.url, hosted: true }
        : { phase: "pending", steps: [] }),
      updatedAt: at
    }
    yield* store((s: ConfigStore) => s.putGrant(grant))
    yield* auditPlugin(user, `${id} ${plugin.version} granted (${grant.tools.join(",")}): ${reason}`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
) // a job that reads the server is another release: out of the catalog until admitted again

export const removePlugin = Effect.fn("api.removePlugin")(
  function*(user: User, id: string) {
    yield* ownPlugin(user, id)
    yield* require_(user, "plugins/grant", pluginRef(user, id))
    const grant = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
    if (!grant) return yield* Effect.fail(new NotFound())
    const at = yield* nowIso
    // Nothing was installed for a grant of a hosted server, so nothing waits on the installer: it goes at once. What the
    // grant was made for decides, not what the entry is now.
    if (grant.hosted) {
      yield* store((s: ConfigStore) => s.deleteGrant(grant))
      yield* auditPlugin(user, `${id} removed`, at)
      return { ok: true }
    }
    const { detail: _, healthy: __, url: ___, hosts: ____, ...kept } = grant
    yield* store((s: ConfigStore) =>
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
  },
  oneAtATime,
  thenSchedules
)

const TryBody = Schema.Struct({
  tool: Schema.String,
  args: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
})

const ON_WORKERS = "Where servers run on the worker machines, the console cannot reach them: try the tool with an agent"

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
  // Calling a tool by hand has no policy check and no approval, so it is for reads only.
  if (plugin.tools.find((t) => t.name === tool)?.sideEffect === "write") {
    return yield* Effect.fail(new Conflict({ reason: "a tool that changes something cannot be tried by hand" }))
  }
  const catalog = yield* PluginsTag
  // A hosted server's key is the secret bound to its slot for the tenant, as a worker reads it.
  const slot = plugin.hosted ? plugin.secrets[0]?.slot : undefined
  const keySecret = slot
    ? resolve(
      yield* ScopesTag,
      yield* store((s: ConfigStore) => s.listBindings(user.tenant)),
      { tenant: user.tenant },
      slot
    )
      .effective?.secret
    : undefined
  const result = yield* catalog.call({ serverId: id, url: grant.url, tenant: user.tenant, tool, args, keySecret }).pipe(
    // Said here, as whoever tries it would look for the fault in the server.
    Effect.catchTag(
      "Unavailable",
      (e) =>
        Effect.fail(
          plugin.hosted ? e : new Conflict({ reason: "the server gave the console no answer. " + ON_WORKERS })
        )
    )
  )
  // The tool name only: arguments and results are payload.
  yield* auditPlugin(user, `${id} tried ${tool}`, yield* nowIso)
  return { result }
})

/**
 * For a worker: the servers it may connect to for its tenant. One that names its machine is told whether an installed
 * server is up there, and whether it is on another: a call that cannot be made here is left to a worker there.
 */
export const workerGrants = Effect.fn("api.workerGrants")((tenant: TenantId, host?: string) =>
  Effect.map(
    grantsOf(tenant),
    (grants) =>
      grants.flatMap((g) =>
        g.desired === "installed" && g.phase === "ready" && g.url
          ? [{
            serverId: g.serverId,
            entryHash: g.entryHash,
            tools: g.tools,
            url: g.url,
            ...(host === undefined || g.hosted ? {} : whereItIs(g, host))
          }]
          : []
      )
  )
)

/** The tenants that have moved away: what is installed for them here is to go. */
const movedAway = Effect.map(
  store((s: MoveStore) => s.listMoves()),
  (all) => new Set(all.filter((m) => m.state === "moved").map((m) => m.tenant))
)

/**
 * For an installer: every server that its machine is to have, or to have no more, of the tenant its credential is for
 * (of every tenant with the development one). Hosted ones are not its business. The servers of a tenant that has moved
 * are to go; the grant stays as it is, as the tenant may come back.
 */
export const installerGrants = Effect.fn("api.installerGrants")(function*(scope: string | undefined) {
  const away = yield* movedAway
  return (yield* store((s: ConfigStore) => s.listGrants()))
    .filter((g) => !g.hosted && (scope === undefined || g.tenant === scope))
    .map((g) => ({
      tenant: g.tenant,
      serverId: g.serverId,
      entryHash: g.entryHash,
      revision: g.revision,
      desired: away.has(g.tenant) ? "removed" as const : g.desired
    }))
})

/** What a machine is called: it is shown, and is a key. */
const HostName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/))
const ReportBody = Schema.Struct({
  host: HostName,
  /** Everything the machine has of the servers of the credential's tenant: what is not named it has not. */
  servers: Schema.Array(Schema.Struct({ tenant: TenantIdSchema, serverId: Schema.String, ...HostServerSchema.fields }))
})

const MAX_DETAIL = 500
const isOffered = (g: Grant) => g.desired === "installed" && g.phase !== "failed"

/** What a machine has now, from its installer, which says it again every few seconds (domain/installs.ts). */
export const installerReport = Effect.fn("api.installerReport")(function*(scope: string | undefined, body: unknown) {
  const { host, servers } = yield* parse(ReportBody, body)
  for (const s of servers) yield* withinTenant(scope, s.tenant)
  const before = yield* store(readGrants)
  const known = (yield* store((s: ConfigStore) => s.listToolHosts())).filter((h) => h.host === host)
  // A tenant it says nothing of any more is one it has nothing of.
  const tenants = new Set([
    ...servers.map((s) => s.tenant),
    ...known.map((h) => h.tenant).filter((t) => scope === undefined || t === scope)
  ])
  for (const tenant of tenants) {
    const its = servers.filter((s) => s.tenant === tenant).map(({ detail, serverId, tenant: _, ...s }) =>
      [serverId, { ...s, ...(detail === undefined ? {} : { detail: detail.slice(0, MAX_DETAIL) }) }] as const
    )
    yield* store((s: ConfigStore) => s.putToolHost({ tenant, host, servers: Object.fromEntries(its) }))
  }

  const hosts = yield* store((s: ConfigStore) => s.listToolHosts())
  const done = before.filter((g) => (scope === undefined || g.tenant === scope) && isGone(g, hosts))
  for (const g of done) yield* store((s: ConfigStore) => s.deleteGrant(g))
  // A server that no machine could install is out of the releases that read it, and one that recovers is back in them.
  const offered = (grants: readonly Grant[], tenant: TenantId) =>
    grants.filter((g) => g.tenant === tenant && isOffered(g)).map((g) => g.serverId).join()
  const after = grantsAsInstalled(before, hosts)
  for (const tenant of tenants) {
    if (offered(before, tenant) !== offered(after, tenant)) yield* reconcileSchedules(tenant)
  }
  return { ok: true }
})
