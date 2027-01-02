import { type AgentSpec, specProblem } from "@agent-platform/arc-llm"
import type { PackInstall, PartOfPack, TenantId } from "@agent-platform/contracts"
import { Effect } from "effect"
import type { DataSourceCatalog } from "../catalog/data-sources"
import type { PluginCatalog } from "../catalog/plugins"
import { agentLimits, startProblem, teamProblem } from "../domain/definition-rules"
import { Conflict } from "../domain/errors"
import type { Job } from "../domain/jobs"
import type { Agent, ApiIntegration } from "../domain/types"
import type { DefinitionStore, PackStore } from "../store/store"
import { store } from "./core"
import { ambiguousTools, type SourceInputs, sourceInputs, sourcesOf, type ToolSource } from "./sources"

// What an agent or a job must be where it is going to live: the tools, skills, peers, members and callers it names are
// there. One set of rules for what a tenant admin types in the console and for what a pack brings. They look at a
// `World`, not at the store, so a pack's lead can be checked with members that are not saved yet.

/** What a definition is checked against: what the tenant has now and, for a pack, what the pack adds to it. */
export interface World {
  readonly tenant: TenantId
  readonly sources: readonly ToolSource[]
  /** Agents made in the console, by id: the only ones a team made here may have. */
  readonly made: ReadonlyMap<string, AgentSpec>
  /** Agents the tenant's workers have registered, those in git among them. */
  readonly registered: readonly Agent[]
  /** Who a job may let call it over A2A, and the secrets its webhook may be checked with (scopes.json). */
  readonly a2aClients: readonly string[]
  readonly hookSecrets: readonly string[]
}

/** What a world is made from. A pack adds its parts to it. */
export interface Holdings {
  readonly inputs: SourceInputs
  readonly made: readonly AgentSpec[]
  readonly registered: readonly Agent[]
}

/** What the tenant has now. */
export const holdings = Effect.fn("api.holdings")(function*(tenant: TenantId) {
  const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(tenant))
  return {
    inputs: yield* sourceInputs(tenant),
    made: made.map((d) => d.spec),
    registered: yield* store((s: DefinitionStore) => s.listAgents(tenant))
  } satisfies Holdings
})

/**
 * The agents that use something. One saved in the console is what its saved spec says, not what a worker last reported,
 * which stays as it was until a worker serves the new spec.
 */
export const usersOf = (
  { made, registered }: Pick<Holdings, "made" | "registered">,
  uses: (
    a: { readonly tools: readonly string[]; readonly skills: readonly string[]; readonly peers: readonly string[] }
  ) => boolean
): string[] => {
  const saved = new Set(made.map((a) => a.id))
  return [
    ...made.filter((a) => uses({ tools: a.tools, skills: a.skills ?? [], peers: a.peers ?? [] })),
    ...registered.filter((a) =>
      !saved.has(a.id) && uses({ tools: a.tools.map((t) => t.name), skills: a.skills ?? [], peers: a.peers ?? [] })
    )
  ].map((a) => a.id).sort()
}

export const worldOf = (tenant: TenantId, { inputs, made, registered }: Holdings): World => {
  const given = inputs.scopes.tenants[tenant]
  return {
    tenant,
    sources: sourcesOf(tenant, inputs),
    made: new Map(made.map((s) => [s.id, s])),
    registered,
    a2aClients: Object.keys(given?.a2aClients ?? {}),
    hookSecrets: given?.hookSecrets ?? []
  }
}

/** The world as it is: nothing added. */
export const savedWorld = (tenant: TenantId) => Effect.map(holdings(tenant), (h) => worldOf(tenant, h))

/**
 * Every tool that may be given to an agent: from API integrations, data sources and granted catalog servers. A name two
 * sources offer is left out, and named in `ambiguous`: no worker would serve an agent that used it.
 */
export const offeredTools = (sources: readonly ToolSource[]) => {
  const ambiguous = ambiguousTools(sources)
  return {
    tools: sources.flatMap((s) => s.tools.filter((t) => !ambiguous.has(t.name)).map((t) => ({ ...t, source: s }))),
    ambiguous
  }
}

export const offeredTwice = (tool: string, by: readonly ToolSource[]) =>
  `${tool} is offered by both ${by.map((s) => `${s.kind} ${s.id}`).join(" and ")}`

const restrictedOf = (tools: ReadonlyArray<{ name: string; classification: string }>) =>
  new Set(tools.filter((t) => t.classification === "restricted").map((t) => t.name))

/** Everything wrong with an agent, apart from its team (`teamProblems`). Empty: it may be saved. */
export const specProblems = (w: World, spec: AgentSpec): readonly string[] => {
  const { tools, ambiguous } = offeredTools(w.sources)
  const restricted = restrictedOf(tools)
  const skills = new Set(w.sources.flatMap((s) => s.skill ?? []))
  const peers = new Set(w.sources.flatMap((s) => s.peer ?? []))
  return [
    agentLimits(spec),
    ...spec.tools.map((t) => {
      const by = ambiguous.get(t)
      return by && offeredTwice(t, by)
    }),
    ...(spec.peers ?? []).filter((id) => !peers.has(id)).map((id) => `${id} is not one of this tenant's peers`),
    // One without a team is not looked at by teamProblem.
    spec.peers && !spec.team && spec.tools.some((t) => restricted.has(t))
      ? "an agent that asks peers may hold no restricted tool"
      : undefined,
    ...(spec.skills ?? []).filter((id) => !skills.has(id)).map((id) => `${id} is not one of this tenant's skills`),
    specProblem(spec, (name) => tools.find((t) => t.name === name)?.parameters)
  ].filter((p) => p !== undefined)
}

/** What is wrong with the teams of these leads, as the world has their members. */
export const teamProblems = (w: World, leads: readonly AgentSpec[]): readonly string[] => {
  const restricted = restrictedOf(offeredTools(w.sources).tools)
  return leads.flatMap((lead) => teamProblem(lead, w.made, restricted) ?? [])
}

/** What stands in the way of a job, and what kind of thing it is: some are lifted in scopes.json, by an operator. */
export type JobProblem =
  | { readonly kind: "agent" | "start"; readonly reason: string }
  | { readonly kind: "a2a_client" | "hook_secret"; readonly name: string; readonly reason: string }

export const jobProblems = (w: World, job: Job): readonly JobProblem[] => {
  const made = w.made.get(job.agentId)
  const registered = w.registered.find((a) => a.id === job.agentId)
  if (!made && !registered) return [{ kind: "agent", reason: `there is no agent ${job.agentId}` }]
  const start = startProblem(job, made?.conversation === true || registered?.conversation === true)
  const secret = job.push?.secret
  return [
    ...(job.a2a?.clients ?? []).filter((c) => !w.a2aClients.includes(c)).map((name) => ({
      kind: "a2a_client" as const,
      name,
      reason: `${name} is not one of this tenant's A2A clients`
    })),
    ...(start ? [{ kind: "start" as const, reason: start }] : []),
    // A hook's secret is one the tenant may use for hooks (scopes.json): a tenant admin must not pick just any.
    ...(secret !== undefined && !w.hookSecrets.includes(secret)
      ? [{
        kind: "hook_secret" as const,
        name: secret,
        reason: `${secret} is not a secret this tenant's webhooks may use`
      }]
      : [])
  ]
}

/** Something that would stop working, and who can do something about it. */
export interface Broken {
  readonly reason: string
  readonly solvedBy: "tenant_admin" | "platform"
}

/**
 * What of `others` and `jobs` works in the world as it is and would not in the one a change makes: an agent whose tool,
 * skill or team member is going, a job whose agent is. Only what works now is looked at, so nothing is refused for a
 * fault it had already.
 */
export const newlyBroken = (
  now: World,
  then: World,
  others: Pick<Holdings, "made" | "registered">,
  jobs: readonly Job[]
): readonly Broken[] => {
  const newly = (before: readonly string[], after: readonly string[]) => after.filter((r) => !before.includes(r))
  const broken = (what: string, reasons: readonly string[], solvedBy: Broken["solvedBy"]): Broken[] =>
    reasons.map((r) => ({ reason: `${what} would no longer work: ${r}`, solvedBy }))
  const problems = (w: World, a: AgentSpec) => [...specProblems(w, a), ...(a.team ? teamProblems(w, [a]) : [])]
  const lacks = (w: World, a: Agent) => {
    const tools = new Set(w.sources.flatMap((s) => s.tools.map((t) => t.name)))
    const skills = new Set(w.sources.flatMap((s) => s.skill ?? []))
    return [
      ...a.tools.filter((t) => !tools.has(t.name)).map((t) => `tool ${t.name} is not in the catalog`),
      ...(a.skills ?? []).filter((s) => !skills.has(s)).map((s) => `${s} is not one of this tenant's skills`)
    ]
  }
  const reasons = (w: World, j: Job) => jobProblems(w, j).map((p) => p.reason)
  return [
    ...others.made.flatMap((a) => broken(`agent ${a.id}`, newly(problems(now, a), problems(then, a)), "tenant_admin")),
    ...others.registered.filter((a) => !now.made.has(a.id)).flatMap((a) =>
      broken(`agent ${a.id}, in git,`, newly(lacks(now, a), lacks(then, a)), "platform")
    ),
    ...jobs.flatMap((j) => broken(`job ${j.id}`, newly(reasons(now, j), reasons(then, j)), "tenant_admin"))
  ]
}

/** The installed pack this definition is a part of. */
export const packOf = (
  installs: readonly PackInstall[],
  kind: PackInstall["parts"][number]["kind"],
  id: string
): PackInstall | undefined => installs.find((i) => i.parts.some((p) => p.kind === kind && p.id === id))

/** For the views: which pack each of this tenant's definitions is a part of, if any. */
export const partOfPack = Effect.fnUntraced(function*(tenant: TenantId) {
  const installs = yield* store((s: PackStore) => s.listPackInstalls(tenant))
  return (kind: PackInstall["parts"][number]["kind"], id: string): { pack?: PartOfPack } => {
    const of = packOf(installs, kind, id)
    return of ? { pack: { id: of.packId, title: of.title, origin: of.origin } } : {}
  }
})

/**
 * A pack's part is changed through the pack only: an upgrade would have to overwrite what was changed by hand, or merge
 * it. Detaching the pack makes its parts ordinary definitions again.
 */
export const requireNotOfPack = Effect.fnUntraced(function*(
  tenant: TenantId,
  kind: PackInstall["parts"][number]["kind"],
  id: string
) {
  const pack = packOf(yield* store((s: PackStore) => s.listPackInstalls(tenant)), kind, id)
  if (pack) {
    return yield* Effect.fail(
      new Conflict({ reason: `this ${kind} belongs to pack ${pack.packId}: detach the pack to change it by hand` })
    )
  }
})

/**
 * Why an integration cannot have this id: a release holds each source of an agent's tools under its id, so it cannot
 * take the id of a catalog server or a data source.
 */
export const reviewedId = (id: string, plugins: PluginCatalog, dataSources: DataSourceCatalog): string | undefined =>
  plugins.list().some((p) => p.id === id)
    ? "a catalog server already has this id"
    : dataSources.list().some((d) => d.id === id)
    ? "a data source already has this id"
    : undefined

/** The tools of an integration that another source offers: each would be offered twice, and no agent could use it. */
export const offeredElsewhere = (
  sources: readonly ToolSource[],
  { id, tools }: Pick<ApiIntegration, "id" | "tools">
): readonly string[] =>
  sources.filter((s) => s.id !== id).flatMap((s) =>
    s.tools.filter((o) => tools.some((t) => t.name === o.name)).map((o) =>
      `${o.name} is offered by ${s.kind} ${s.id} already`
    )
  )
