import { type Peer, peerHost } from "@agent-platform/arc-a2a/peers"
import type { TenantId } from "@agent-platform/contracts"
import { Effect } from "effect"
import type { DataSourceCatalog } from "../catalog/data-sources"
import type { PeerCatalog } from "../catalog/peers"
import type { PluginCatalog } from "../catalog/plugins"
import type { SkillCatalog } from "../catalog/skills"
import { Conflict } from "../domain/errors"
import type { Scopes } from "../domain/scopes"
import type { ApiIntegration, Grant } from "../domain/types"
import {
  catalogEntryVersion,
  dataSourceVersion,
  integrationVersion,
  peerVersion,
  skillVersion,
  type Version
} from "../domain/versions"
import type { DefinitionStore, PeerDefinition, SkillDefinition } from "../store/store"
import { DataSourcesTag, PeersTag, PluginsTag, ScopesTag, SkillsTag, store } from "./core"
import { readGrants } from "./grants"

// Where an agent's tools come from, for one tenant: the API integrations saved in the console, the data sources of
// db-catalog/ the tenant has (scopes.json `databases`), and the catalog servers granted to it. Each is a source with an
// id and a version; a release holds the version of every source its agent reads, so a change to any of them is another
// release. Ids are unique across the three: an integration cannot take the id of a data source or catalog server, one
// saved before a source with its id was added to git is not offered, and the API refuses to start when a data source
// and a catalog server share one.

export type SourceKind = "api" | "database" | "catalog" | "skill" | "peer"

/** A tool as the console offers it, and what checking a spec needs of it. */
export interface OfferedTool {
  readonly name: string
  readonly description: string
  readonly classification: string
  readonly parameters: readonly string[]
  readonly writes: boolean
}

export interface ToolSource {
  readonly kind: SourceKind
  readonly id: string
  readonly version: Version
  readonly tools: readonly OfferedTool[]
  /**
   * Slots whose bound secret the worker sends with each call: a hosted server's key. Which name is bound is part of
   * what a manager admits, as a model key or database login is.
   */
  readonly keySlots: readonly string[]
  /** For a skill: its id. It offers no tool; an agent reads it because its declaration names it. */
  readonly skill?: string
  /** For a peer: its id. It offers no tool either. */
  readonly peer?: string
}

const apiSource = (i: ApiIntegration): ToolSource => ({
  kind: "api",
  id: i.id,
  version: integrationVersion(i),
  // Its key is saved with it, so it is in its version.
  keySlots: [],
  tools: i.tools.map((t) => ({
    name: t.name,
    description: t.description,
    classification: t.classification,
    parameters: t.parameters.map((p) => p.name),
    writes: t.method !== undefined && t.method !== "GET"
  }))
})

/** What the sources of a tenant are made from, read from wherever the caller reads them. */
export interface SourceInputs {
  readonly integrations: readonly ApiIntegration[]
  readonly scopes: Scopes
  readonly dataSources: DataSourceCatalog
  readonly plugins: PluginCatalog
  readonly grants: readonly Grant[]
  readonly skills: SkillCatalog
  readonly peers: PeerCatalog
  /** The tenant's skills written in the console. */
  readonly madeSkills: readonly SkillDefinition[]
  /** The tenant's remote agents added in the console. */
  readonly madePeers: readonly PeerDefinition[]
}

/** The skills a tenant has from git: its own, and the common ones it is listed for (scopes.json `skills`). */
export const gitSkills = (tenant: TenantId, scopes: Scopes, catalog: SkillCatalog) => {
  const given = new Set(scopes.tenants[tenant]?.skills ?? [])
  return [...catalog.ownOf(tenant), ...catalog.list().filter((s) => given.has(s.id))]
}

/**
 * The skills a tenant may give an agent: those it has from git and those its administrator wrote. A skill in git wins its
 * id for the tenants that have it, also over one written before it came; another tenant's own skill of that id stays.
 */
export const usableSkills = (
  tenant: TenantId,
  scopes: Scopes,
  catalog: SkillCatalog,
  made: readonly SkillDefinition[]
) => {
  const git = gitSkills(tenant, scopes, catalog)
  const taken = new Set(git.map((s) => s.id))
  return [
    ...git.map((skill) => ({ skill, origin: "git" as const })),
    ...made.filter((d) => d.tenant === tenant && !taken.has(d.id)).map((d) => ({
      skill: d.skill,
      origin: "console" as const
    }))
  ]
}

/**
 * The peers a tenant has: those of git listed for it (scopes.json `peers`) and those its administrator added in the
 * console. A peer of git wins its id for the tenant that has it. `ready`: its secret, when it has one, may be sent to
 * the host of its card (`apiKeys`). That is asked at each reading, so a secret the operator took back is not sent again,
 * and a peer is never asked without the secret it was saved with.
 */
export const tenantPeerList = (
  tenant: TenantId,
  scopes: Scopes,
  catalog: PeerCatalog,
  made: readonly PeerDefinition[]
) => {
  const given = new Set(scopes.tenants[tenant]?.peers ?? [])
  const keys = Object.entries(scopes.tenants[tenant]?.apiKeys ?? {})
  const ready = ({ card, secret }: Peer) =>
    secret === undefined || keys.some(([name, hosts]) => name === secret && hosts.includes(peerHost(card) ?? ""))
  const git = catalog.list().filter((p) => given.has(p.id))
  const taken = new Set(git.map((p) => p.id))
  return [
    ...git.map((peer) => ({ peer, origin: "git" as const, ready: ready(peer), definition: undefined })),
    ...made.filter((d) => d.tenant === tenant && !taken.has(d.id)).map((definition) => ({
      peer: definition.peer,
      origin: "console" as const,
      ready: ready(definition.peer),
      definition
    }))
  ]
}

/** The peers a tenant's agents may ask. */
export const usablePeers = (...has: Parameters<typeof tenantPeerList>) => tenantPeerList(...has).filter((p) => p.ready)

/** The same, read through the API's services. */
export const tenantSkills = Effect.fn("api.tenantSkills")(function*(tenant: TenantId) {
  return usableSkills(
    tenant,
    yield* ScopesTag,
    yield* SkillsTag,
    yield* store((s: DefinitionStore) => s.listSkillDefinitions(tenant))
  )
})

/**
 * Every source of tools the tenant has now. A catalog server counts while it is granted as reviewed and has not failed
 * to install: not only once ready, so installing it again (to grant another tool) does not make releases stale.
 */
export const sourcesOf = (tenant: TenantId, i: SourceInputs): readonly ToolSource[] => {
  // Reviewed in git, a data source or catalog server wins its id over an integration saved before it came.
  const reviewed = new Set([...i.dataSources.list().map((d) => d.id), ...i.plugins.list().map((p) => p.id)])
  const apis = i.integrations.filter((x) => !reviewed.has(x.id)).map(apiSource)
  const has = new Set(i.scopes.tenants[tenant]?.databases ?? [])
  const databases = i.dataSources.list().filter((d) => has.has(d.id)).map((source): ToolSource => ({
    kind: "database",
    id: source.id,
    version: dataSourceVersion(source),
    // Its login slot (`db.<id>.url`) is admitted with the model keys already.
    keySlots: [],
    tools: source.queries.map((q) => ({
      name: q.name,
      description: q.description,
      classification: q.classification,
      parameters: Object.keys(q.parameters),
      writes: false
    }))
  }))
  const grants = i.grants.filter((g) => g.tenant === tenant && g.desired === "installed" && g.phase !== "failed")
  const catalog = grants.flatMap((g): ToolSource[] => {
    const info = i.plugins.list().find((p) => p.id === g.serverId)
    const content = i.plugins.content(g.serverId)
    // A grant of an entry that has since changed is not used until it is granted again.
    if (!info || !content || info.hash !== g.entryHash) return []
    return [{
      kind: "catalog",
      id: info.id,
      version: catalogEntryVersion(content),
      // An installed server is given its secrets by the installer, never by a worker.
      keySlots: info.hosted ? info.secrets.map((x) => x.slot) : [],
      tools: info.tools.filter((t) => g.tools.includes(t.name)).map((t) => ({
        name: t.name,
        description: t.description,
        classification: t.classification,
        parameters: Object.keys(t.parameters),
        writes: t.sideEffect === "write"
      }))
    }]
  })
  const skills = usableSkills(tenant, i.scopes, i.skills, i.madeSkills).map(({ skill: s }): ToolSource => ({
    kind: "skill",
    id: `skill:${s.id}`,
    skill: s.id,
    version: skillVersion(s),
    keySlots: [],
    tools: []
  }))
  const peers = usablePeers(tenant, i.scopes, i.peers, i.madePeers).map(({ peer }): ToolSource => ({
    kind: "peer",
    id: `peer:${peer.id}`,
    peer: peer.id,
    version: peerVersion(peer),
    keySlots: [],
    tools: []
  }))
  return [...apis, ...databases, ...catalog, ...skills, ...peers]
}

/** What a tenant's sources are made from now, read through the API's services. */
export const sourceInputs = Effect.fn("api.sourceInputs")(function*(tenant: TenantId) {
  return {
    integrations: yield* store((s: DefinitionStore) => s.listIntegrations(tenant)),
    scopes: yield* ScopesTag,
    dataSources: yield* DataSourcesTag,
    plugins: yield* PluginsTag,
    grants: yield* store(readGrants),
    skills: yield* SkillsTag,
    peers: yield* PeersTag,
    madeSkills: yield* store((s: DefinitionStore) => s.listSkillDefinitions(tenant)),
    madePeers: yield* store((s: DefinitionStore) => s.listPeerDefinitions(tenant))
  } satisfies SourceInputs
})

/** The tenant's sources as they are. */
export const tenantSources = (tenant: TenantId) =>
  Effect.map(sourceInputs(tenant), (inputs) => sourcesOf(tenant, inputs))

/**
 * Refuses a trial or a test while the worker still serves a skill as it was before an edit. The spec's hash, which pins
 * such a run, does not change when a skill does, so the run would follow the old text and look like the new one's.
 */
export const requireSkillsServed = Effect.fn("api.requireSkillsServed")(function*(tenant: TenantId, agentId: string) {
  const agents = yield* store((s: DefinitionStore) => s.listAgents(tenant))
  const agent = agents.find((a) => a.id === agentId)
  const all = [agent, ...(agent?.team ?? []).map((id) => agents.find((a) => a.id === id))]
  const now = new Map((yield* tenantSkills(tenant)).map((s) => [s.skill.id, skillVersion(s.skill).hash]))
  const behind = all.some((a) => (a?.skills ?? []).some((id) => a?.integrations?.[`skill:${id}`] !== now.get(id)))
  if (behind) {
    return yield* Effect.fail(
      new Conflict({ reason: "the worker has not picked up this agent's skills as they are now: try again shortly" })
    )
  }
})

/**
 * The sources that offer any of these tools, sorted by id: the rule the worker uses for the versions it serves, so the
 * two agree. A tool two sources offer reads both, and is served by neither (`ambiguousTools`).
 */
export const sourcesRead = (tools: Iterable<string>, sources: readonly ToolSource[]): readonly ToolSource[] => {
  const names = new Set(tools)
  return sources.filter((s) => s.tools.some((t) => names.has(t.name))).sort((a, b) => a.id.localeCompare(b.id))
}

/** Tool names more than one source offers: no agent may name them, as no worker serves them. */
export const ambiguousTools = (sources: readonly ToolSource[]): ReadonlyMap<string, readonly ToolSource[]> => {
  const by = new Map<string, ToolSource[]>()
  for (const s of sources) for (const t of s.tools) by.set(t.name, [...(by.get(t.name) ?? []), s])
  return new Map([...by].filter(([, offering]) => offering.length > 1))
}

/** The peers a tenant's agents may ask now, read through the API's services. */
export const tenantPeers = Effect.fn("api.tenantPeers")(function*(tenant: TenantId) {
  return usablePeers(
    tenant,
    yield* ScopesTag,
    yield* PeersTag,
    yield* store((s: DefinitionStore) => s.listPeerDefinitions(tenant))
  )
})

/**
 * For a worker: the peers the tenant may ask, and their versions. One of git it compares with its own copy of
 * peer-catalog/; one added in the console it takes from here, and holds it to what an address nobody reviewed may reach.
 */
export const workerPeers = Effect.fn("api.workerPeers")(function*(tenant: TenantId) {
  return (yield* tenantPeers(tenant)).map(({ peer, origin }) => ({
    id: peer.id,
    version: peerVersion(peer).hash,
    ...(origin === "console" ? { peer } : {})
  }))
})

/**
 * For a worker: the tenant's skills and their versions. One in git it compares with its own copy of skills/; one
 * written in the console it takes from here, as it takes console agents.
 */
export const workerSkills = Effect.fn("api.workerSkills")(function*(tenant: TenantId) {
  return (yield* tenantSkills(tenant)).map(({ skill, origin }) => ({
    id: skill.id,
    version: skillVersion(skill).hash,
    ...(origin === "console" ? { skill } : {})
  }))
})

/** For a worker: the tenant's data sources and their versions, which it compares with its own copy of db-catalog. */
export const workerDatabases = Effect.fn("api.workerDatabases")(function*(tenant: TenantId) {
  const has = new Set((yield* ScopesTag).tenants[tenant]?.databases ?? [])
  return (yield* DataSourcesTag).list().filter((d) => has.has(d.id)).map((d) => ({
    id: d.id,
    version: dataSourceVersion(d).hash
  }))
})
