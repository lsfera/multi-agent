import type { SecretStore } from "@agent-platform/arc-config"
import { dbCatalog, type Source } from "@agent-platform/arc-db"
import { type AgentSpec, specHash, type ToolCatalog } from "@agent-platform/arc-llm"
import { connectionFor, decodeIntegration, type LoadedEntry, mcpCatalog } from "@agent-platform/arc-mcp"
import { canonicalHash, ToolFailed } from "@agent-platform/arc-runtime"
import { controlApiLedger, fetchBinding, fetchDatabases, fetchGrants } from "@agent-platform/control-api"
import { Data, Effect, Option } from "effect"
import {
  type ControlApi,
  definitionOf,
  integrationOf,
  type Saved,
  savedIntegrations,
  serveIntegration
} from "./integrations"

// Where the generic worker's tools come from: the API integrations saved in the console, the data sources of
// db-catalog/ its tenant has, and the catalog servers granted to its tenant. Each is an offer with an id, a version and
// the tools it gives; an agent is served when each tool it names is offered by exactly one of them. The data sources
// and catalog entries are this worker's own copy of the repository: one whose version differs from the control API's
// is not used, so a run is never held to one version and served another.

export type Offer =
  | {
    readonly kind: "api"
    readonly id: string
    readonly version: string
    readonly tools: ReadonlySet<string>
    readonly saved: Saved
  }
  | {
    readonly kind: "database"
    readonly id: string
    readonly version: string
    readonly tools: ReadonlySet<string>
    readonly source: Source
  }
  | {
    readonly kind: "catalog"
    readonly id: string
    readonly version: string
    readonly tools: ReadonlySet<string>
    readonly loaded: LoadedEntry
    readonly url: string
    /** A hosted server's key: the secret name bound to its slot for the tenant now. Another one is another offer. */
    readonly keySecret?: string | undefined
  }

/** The repository's data sources and catalog entries as this worker read them at startup. */
export interface LocalCatalogs {
  readonly databases: readonly Source[]
  readonly catalog: readonly LoadedEntry[]
}

/** A saved integration as an offer. One that cannot be served offers nothing, and says so when an agent needs it. */
export const apiOffers = (saved: ReadonlyMap<string, Saved>) =>
  Effect.forEach([...saved.values()], (s) =>
    decodeIntegration(definitionOf(s)).pipe(
      Effect.option,
      Effect.map((d): Offer => ({
        kind: "api",
        id: s.id,
        version: s.version,
        tools: new Set(Option.isSome(d) ? d.value.tools.map((t) => t.name) : []),
        saved: s
      }))
    ))

/** What can be offered now, and why some of this worker's own sources cannot be. */
export const offersNow = (api: ControlApi, local: LocalCatalogs) =>
  Effect.gen(function*() {
    const notes: string[] = []
    // The sources this worker has another copy of than the control API: named as such when an agent needs one.
    const differs = new Set<string>()
    // Reviewed in git, a data source or catalog server wins its id over an integration saved before it came.
    const reviewed = new Set([...local.databases.map((d) => d.id), ...local.catalog.map((e) => e.entry.id)])
    const apis = (yield* apiOffers(yield* savedIntegrations(api))).filter((o) => {
      if (!reviewed.has(o.id)) return true
      notes.push(`the saved integration ${o.id} has the id of a data source or catalog server: not used`)
      return false
    })
    const databases = (yield* fetchDatabases(api.apiUrl, api.ingestToken, api.tenant)).flatMap((d): Offer[] => {
      const source = local.databases.find((s) => s.id === d.id)
      if (!source) {
        notes.push(`data source ${d.id} is not in this worker's db-catalog`)
        return []
      }
      if (canonicalHash(source) !== d.version) {
        notes.push(`data source ${d.id} differs from the control API's: run both from the same db-catalog`)
        differs.add(d.id)
        return []
      }
      return [{
        kind: "database",
        id: d.id,
        version: d.version,
        tools: new Set(source.queries.map((q) => q.name)),
        source
      }]
    })
    const catalog = yield* Effect.forEach(
      yield* fetchGrants(api.apiUrl, api.ingestToken, api.tenant),
      (g) =>
        Effect.gen(function*() {
          const loaded = local.catalog.find((e) => e.entry.id === g.serverId)
          if (!loaded || loaded.hash !== g.entryHash) {
            notes.push(`granted ${g.serverId} differs from this worker's catalog: not used`)
            differs.add(g.serverId)
            return []
          }
          const granted = new Set(g.tools)
          // Read with every look, so binding another key to the slot serves the server again with it.
          const slot = loaded.kind === "hosted" ? loaded.entry.hosted.key?.slot : undefined
          const keySecret = slot
            ? yield* fetchBinding(api.apiUrl, api.ingestToken, { tenant: api.tenant, slot })
            : undefined
          return [
            {
              kind: "catalog",
              id: g.serverId,
              version: g.entryHash,
              tools: new Set(loaded.manifest.tools.map((t) => t.name).filter((t) => granted.has(t))),
              loaded,
              url: g.url,
              keySecret
            } satisfies Offer
          ]
        })
    ).pipe(Effect.map((all) => all.flat()))
    return { offers: [...apis, ...databases, ...catalog], notes, differs }
  })

/**
 * A lead is served only with its whole team: each member it may hand work to is among `ready` and leads none itself.
 * `all` only makes the reason say which of the two it was.
 */
export const withWholeTeams = (ready: ReadonlyArray<AgentSpec>, all: ReadonlyArray<AgentSpec>) => {
  const own = new Set(ready.filter((s) => !s.team).map((s) => s.id))
  const left: Array<{ agent: string; reason: string }> = []
  const served = ready.filter((spec) => {
    const missing = spec.team?.find((id) => !own.has(id))
    if (missing === undefined) return true
    const why = all.some((s) => s.id === missing && s.team) ? "leads a team of its own" : "is not served"
    left.push({ agent: spec.id, reason: `its team member ${missing} ${why}` })
    return false
  })
  return { served, left }
}

/**
 * Which agents can be served with what is offered now, why the others cannot, and the offers those need. `local`, this
 * worker's own catalogs, and `differs`, the sources whose copy here is not the control API's, only make the reasons
 * say where a tool that nothing offers would come from.
 */
export const plan = (
  specs: ReadonlyArray<AgentSpec>,
  offers: ReadonlyArray<Offer>,
  local: LocalCatalogs = { databases: [], catalog: [] },
  differs: ReadonlySet<string> = new Set()
) => {
  const ready: AgentSpec[] = []
  const skipped: Array<{ agent: string; reason: string }> = []
  const needed = new Map<string, Offer>()
  const usedBy = new Map<string, Offer[]>()
  const reasonFor = (tool: string): string | Offer => {
    const by = offers.filter((o) => o.tools.has(tool))
    if (by.length === 1) return by[0]!
    if (by.length > 1) return `${tool} is offered by both ${by.map((o) => `${o.kind} ${o.id}`).join(" and ")}`
    const id = integrationOf(tool)
    const database = local.databases.find((d) => d.queries.some((q) => q.name === tool))
    const server = local.catalog.find((e) => e.manifest.tools.some((t) => t.name === tool))
    const from = database?.id ?? server?.entry.id
    if (from && differs.has(from)) {
      return `this worker's copy of "${from}" differs from the control API's: run both from the same commit`
    }
    if (database) return `the tenant has no data source "${id}": add it to the tenant's databases in scopes.json`
    if (server) return `${tool} of the catalog server "${server.entry.id}" is not granted: grant it under Catalog`
    const named = offers.find((o) => o.kind === "api" && o.id === id)
    if (!named) return `no API integration "${id}" is saved: add it in the console under APIs`
    return named.tools.size === 0
      ? `the saved integration "${id}" cannot be served`
      : `the integration "${id}" does not offer ${tool}`
  }
  for (const spec of specs) {
    const uses: Offer[] = []
    let reason: string | undefined
    for (const tool of spec.tools) {
      const found = reasonFor(tool)
      if (typeof found === "string") {
        reason = found
        break
      }
      uses.push(found)
    }
    if (reason) {
      skipped.push({ agent: spec.id, reason })
      continue
    }
    ready.push(spec)
    usedBy.set(spec.id, uses)
  }
  const { served, left } = withWholeTeams(ready, specs)
  skipped.push(...left)
  for (const spec of served) {
    for (const o of usedBy.get(spec.id)!) needed.set(`${o.kind}:${o.id}`, o)
  }
  return { ready: served, skipped, needed: [...needed.values()] }
}

/** Changes exactly when what is served would: the agents, the sources behind them and the tools granted of each. */
export const versionOf = (p: { ready: ReadonlyArray<AgentSpec>; needed: ReadonlyArray<Offer> }) =>
  canonicalHash({
    agents: p.ready.map(specHash).sort(),
    sources: p.needed.map((o) =>
      `${o.kind}:${o.id}:${o.version}:${[...o.tools].sort().join(",")}:${
        o.kind === "catalog" ? `${o.url}:${o.keySecret ?? ""}` : ""
      }`
    ).sort()
  })

/** The version of each source an agent's tools come from, by id: what every run records and is held to. */
export const versionsFor = (spec: AgentSpec, needed: ReadonlyArray<Offer>) =>
  Object.fromEntries(
    needed.filter((o) => spec.tools.some((t) => o.tools.has(t))).map((o) => [o.id, o.version])
  )

export class GrantChanged extends Data.TaggedError("GrantChanged")<{ readonly server: string }> {}

/** One offer's tools, for as long as the scope lives. */
export const serveOffer = (
  offer: Offer,
  o: ControlApi & { secrets: SecretStore; internalHosts: ReadonlySet<string>; allowPlaintext: boolean }
) =>
  Effect.gen(function*() {
    switch (offer.kind) {
      case "api":
        return yield* serveIntegration(offer.saved, o)
      case "database":
        // Which login a run uses is asked on every call: the job's, its team's or the tenant's.
        return dbCatalog({
          source: offer.source,
          secrets: o.secrets,
          allowPlaintext: o.allowPlaintext,
          loginFor: (q) => fetchBinding(o.apiUrl, o.ingestToken, { ...q, slot: `db.${offer.id}.url` })
        })
      case "catalog": {
        const { loaded, keySecret } = offer
        // A hosted server's key is the secret named in the offer; its value is read when connecting.
        const manifest = { ...loaded.manifest, tools: loaded.manifest.tools.filter((t) => offer.tools.has(t.name)) }
        // Connected at the first call: a server that is down fails its calls, not the agents that do not use it, and
        // is used again as soon as it answers.
        const catalog = yield* mcpCatalog({
          manifest,
          connections: { [o.tenant]: yield* connectionFor(loaded, o.tenant, { url: offer.url, keySecret }) },
          secrets: o.secrets,
          ledger: controlApiLedger(o.apiUrl, o.ingestToken),
          lazy: true
        })
        // Every call first checks that the grant still stands as it was: a revoked server is not called again.
        const current = Effect.gen(function*() {
          const grant = (yield* fetchGrants(o.apiUrl, o.ingestToken, o.tenant)).find((g) => g.serverId === offer.id)
          if (!grant || grant.entryHash !== offer.version) {
            return yield* Effect.fail(new GrantChanged({ server: offer.id }))
          }
          return grant
        })
        return Object.fromEntries(
          Object.entries(catalog).map(([name, entry]) => [name, {
            descriptor: entry.descriptor,
            impl: (args, ctx) =>
              current.pipe(
                Effect.flatMap((g) =>
                  g.tools.includes(name) ? Effect.void : Effect.fail(new GrantChanged({ server: offer.id }))
                ),
                Effect.mapError((e) =>
                  new ToolFailed({
                    tool: name,
                    cause: e._tag === "GrantChanged" ? "grant_changed" : "control_api_unavailable"
                  })
                ),
                Effect.andThen(entry.impl(args, ctx))
              )
          }])
        ) satisfies ToolCatalog
      }
    }
  })
