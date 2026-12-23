import { peerHost } from "@agent-platform/arc-a2a/peers"
import type { AgentSpec } from "@agent-platform/arc-llm"
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { PackBlocker, PackInstall, PackPlan, TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { packProblems } from "../catalog/packs"
import { MAX_TENANT_SKILLS } from "../domain/definition-rules"
import { BadRequest } from "../domain/errors"
import { draftRequest } from "../domain/integration-request"
import { type Job, JobSchema } from "../domain/jobs"
import {
  applySettings,
  inOrder,
  installedJob,
  type Pack,
  type PackParts,
  type PackSetting,
  settingTarget
} from "../domain/packs"
import { dbSlot, resolve } from "../domain/scopes"
import type { Agent, ApiIntegration, Binding, User } from "../domain/types"
import { agentVersion, integrationVersion, jobVersion, skillVersion } from "../domain/versions"
import type { ConfigStore, DefinitionStore, PackStore, PackUpload, RunStore, SkillDefinition } from "../store/store"
import {
  type Holdings,
  holdings,
  jobProblems,
  offeredElsewhere,
  offeredTools,
  offeredTwice,
  packOf,
  reviewedId,
  specProblems,
  teamProblems,
  type World,
  worldOf
} from "./checks"
import { JobsTag, store } from "./core"
import { keysOf, permitted } from "./integrations"
import { tenantJobContexts, tenantJobs } from "./jobs"
import { sourcesRead, usablePeers, usableSkills } from "./sources"

// What installing, upgrading or removing an agent pack would do (docs/agent-packs-plan.md). A plan puts a pack's parts
// beside what the tenant has, holds them to the rules the console holds its forms to (checks.ts), and says everything
// that stands in the way at once. It writes nothing and grants nothing: what is missing is for a person to give, and it
// says who.

/** A pack a tenant may install, and where it came from. */
export interface Offered {
  readonly pack: Pack
  readonly origin: PackInstall["origin"]
  readonly upload?: Omit<PackUpload, "summary">
}

type Part = PackBlocker["parts"][number]
const part = (kind: Part["kind"]) => (x: { readonly id: string }): Part => ({ kind, id: x.id })
const keyOf = ({ id, kind }: Part) => `${kind} ${id}`

/** A pack's parts as they would be saved for a tenant. An API that could not be is left out, and why is in `refused`. */
export interface Drafted {
  readonly integrations: readonly ApiIntegration[]
  readonly skills: readonly SkillDefinition[]
  readonly agents: PackParts["agents"]
  readonly jobs: readonly Job[]
}

const draft = Effect.fnUntraced(function*(user: User, parts: PackParts, at: string) {
  const by = { tenant: user.tenant, createdBy: user.id, createdAt: at }
  const [integrations, refused] = yield* Effect.partition(parts.integrations, (i) =>
    draftRequest(i).pipe(
      Effect.map(({ definition: _, ...drafted }): ApiIntegration => ({ ...drafted, ...by })),
      Effect.mapError((e) => ({ id: i.id, reason: `${i.id}: ${e.reason}` }))
    ))
  const drafted = {
    integrations,
    skills: parts.skills.map((skill) => ({ id: skill.id, skill, ...by })),
    agents: inOrder(parts.agents),
    jobs: parts.jobs.map((j) => installedJob(user.tenant, j))
  } satisfies Drafted
  return { drafted, refused }
})

/**
 * What the tenant has without these parts. What a worker registered of an agent goes with it: that is what the agent was,
 * and not one in git.
 */
const without = (h: Holdings, parts: readonly Part[]): Holdings => {
  const gone = new Set(parts.map(keyOf))
  const left = <A extends { readonly id: string }>(kind: Part["kind"], all: readonly A[]) =>
    all.filter(({ id }) => !gone.has(keyOf({ kind, id })))
  return {
    ...h,
    inputs: {
      ...h.inputs,
      integrations: left("integration", h.inputs.integrations),
      madeSkills: left("skill", h.inputs.madeSkills)
    },
    made: left("agent", h.made),
    registered: left("agent", h.registered)
  }
}

/** What the tenant has with the pack's parts in it. A part takes the place of one with its id, which is reported. */
const adding = (h: Holdings, d: Drafted): Holdings => {
  const rest = without(h, [
    ...d.integrations.map(part("integration")),
    ...d.skills.map(part("skill")),
    ...d.agents.map(part("agent"))
  ])
  return {
    ...rest,
    inputs: {
      ...rest.inputs,
      integrations: [...rest.inputs.integrations, ...d.integrations],
      madeSkills: [...rest.inputs.madeSkills, ...d.skills]
    },
    made: [...rest.made, ...d.agents]
  }
}

/** One line of JSON to put under the tenant in scopes.json, beside what is there. */
const line = (key: string, value: unknown) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`

/** The ids the pack needs that something else has. `others`: what the tenant has that is not of this pack. */
const takenIds = Effect.fnUntraced(function*(
  tenant: TenantId,
  others: Holdings,
  d: Drafted,
  installs: readonly PackInstall[],
  own: ReadonlySet<string>
) {
  const { dataSources, integrations, madeSkills, plugins, scopes, skills } = others.inputs
  const gitSkills = usableSkills(tenant, scopes, skills, []).map((s) => s.skill.id)
  const gitJobs = yield* JobsTag
  // A job's id is one across tenants, so another tenant's counts too. It is not said whose it is.
  const jobs = (yield* store((s: DefinitionStore) => s.listAllJobDefinitions()))
    .filter((x) => x.tenant !== tenant || !own.has(keyOf(part("job")(x))))
  const taken = (of: Part, reason: string, solvedBy: PackBlocker["solvedBy"]): PackBlocker => {
    const owner = packOf(installs, of.kind, of.id)
    return { kind: "id_taken", reason: owner ? `${reason}, from pack ${owner.packId}` : reason, parts: [of], solvedBy }
  }
  return [
    ...d.integrations.flatMap((i) => {
      const reviewed = reviewedId(i.id, plugins, dataSources)
      if (reviewed) return [taken(part("integration")(i), reviewed, "platform")]
      return integrations.some((x) => x.id === i.id)
        ? [taken(part("integration")(i), "an integration with this id already exists", "tenant_admin")]
        : []
    }),
    ...d.skills.flatMap((s) =>
      gitSkills.includes(s.id)
        ? [taken(part("skill")(s), "a skill in git has this id", "platform")]
        : madeSkills.some((x) => x.id === s.id)
        ? [taken(part("skill")(s), "a skill with this id already exists", "tenant_admin")]
        : []
    ),
    ...d.agents.flatMap((a) =>
      others.made.some((x) => x.id === a.id)
        ? [taken(part("agent")(a), "an agent with this id already exists", "tenant_admin")]
        // Registered by a worker and not made here: one of those in git.
        : others.registered.some((x) => x.id === a.id)
        ? [taken(
          part("agent")(a),
          "an agent in git has this id (once no worker serves it, a tenant admin can forget it in the tenant settings)",
          "platform"
        )]
        : []
    ),
    ...d.jobs.flatMap((j) => {
      const inGit = gitJobs.find((x) => x.id === j.id)
      const saved = jobs.find((x) => x.id === j.id)
      if (!inGit && !saved) return []
      return [
        inGit?.tenant === tenant
          ? taken(part("job")(j), "a job in git has this id", "platform")
          : saved?.tenant === tenant
          ? taken(part("job")(j), "a job with this id already exists", "tenant_admin")
          : taken(part("job")(j), "this job id is already taken", "platform")
      ]
    })
  ]
})

/** What the pack requires, and the tenant does not have. */
const missing = (pack: Pack, h: Holdings, w: World): readonly PackBlocker[] => {
  const { dataSources, peers, plugins, scopes } = h.inputs
  const users = (names: readonly string[]) =>
    inOrder(pack.agents).filter((a) => names.some((n) => a.tools.includes(n) || a.peers?.includes(n))).map(
      part("agent")
    )
  /** The tools of one source the tenant is not offered. */
  const lacking = (kind: "catalog" | "database", id: string, tools: readonly string[]) => {
    const source = w.sources.find((s) => s.kind === kind && s.id === id)
    return tools.filter((t) => !source?.tools.some((o) => o.name === t))
  }
  const servers = Object.entries(pack.requires.servers).flatMap(([id, tools]): PackBlocker[] => {
    const info = plugins.list().find((p) => p.id === id)
    const unknown = tools.filter((t) => !info?.tools.some((o) => o.name === t))
    if (!info || unknown.length > 0) {
      const reason = info
        ? `the catalog server ${id} has no tool ${unknown.join(", ")}`
        : `there is no catalog server ${id}`
      return [{ kind: "server", reason, parts: users(tools), solvedBy: "platform" }]
    }
    const lack = lacking("catalog", id, tools)
    return lack.length === 0 ? [] : [{
      kind: "server",
      reason: `the catalog server ${id} is not granted with ${lack.join(", ")}`,
      parts: users(lack),
      solvedBy: "tenant_admin"
    }]
  })
  const databases = Object.entries(pack.requires.databases).flatMap(([id, queries]): PackBlocker[] => {
    const lack = lacking("database", id, queries)
    if (lack.length === 0) return []
    const source = dataSources.list().find((d) => d.id === id)
    const unknown = queries.filter((q) => !source?.queries.some((x) => x.name === q))
    const base = { kind: "database" as const, parts: users(queries), solvedBy: "platform" as const }
    return source === undefined
      ? [{ ...base, reason: `there is no data source ${id}` }]
      : unknown.length > 0
      ? [{ ...base, reason: `the data source ${id} has no query ${unknown.join(", ")}` }]
      : [{ ...base, reason: `this tenant does not have the data source ${id}`, scopes: line("databases", [id]) }]
  })
  const given = scopes.tenants[w.tenant]?.peers ?? []
  const usable = usablePeers(w.tenant, scopes, peers)
  const strangers = pack.requires.peers.filter((id) => !usable.some((p) => p.id === id)).map((id): PackBlocker => {
    const peer = peers.list().find((p) => p.id === id)
    const base = { kind: "peer" as const, parts: users([id]), solvedBy: "platform" as const }
    if (!peer) return { ...base, reason: `there is no peer ${id}` }
    if (!given.includes(id)) {
      return { ...base, reason: `${id} is not one of this tenant's peers`, scopes: line("peers", [id]) }
    }
    const host = peerHost(peer.card) ?? ""
    return {
      ...base,
      reason: `the token of the peer ${id} may not be sent to ${host}`,
      scopes: line("apiKeys", { [peer.secret]: [host] })
    }
  })
  const { ambiguous, tools: offered } = offeredTools(w.sources)
  const tools = pack.requires.tools.filter((t) => !ambiguous.has(t) && !offered.some((o) => o.name === t)).map((
    t
  ): PackBlocker => ({
    kind: "tool",
    reason: `no API of this tenant offers ${t}`,
    parts: users([t]),
    solvedBy: "tenant_admin"
  }))
  const own = new Set(
    h.inputs.integrations.filter((i) => pack.integrations.some((p) => p.id === i.id)).flatMap((i) =>
      i.tools.map((t) => t.name)
    )
  )
  const twice = [...ambiguous].filter(([t]) => !own.has(t) && users([t]).length > 0).map(([t, by]): PackBlocker => ({
    kind: "tool",
    reason: offeredTwice(t, by),
    parts: users([t]),
    solvedBy: "tenant_admin"
  }))
  return [...servers, ...databases, ...strangers, ...tools, ...twice]
}

/** The agents without what is not on offer: that is reported already, and the other rules can still be checked. */
const withoutMissing = (w: World, agents: PackParts["agents"]): PackParts["agents"] => {
  const tools = new Set(offeredTools(w.sources).tools.map((t) => t.name))
  const peers = new Set(w.sources.flatMap((s) => s.peer ?? []))
  return agents.map(({ peers: asked, ...a }) => {
    const reachable = (asked ?? []).filter((p) => peers.has(p))
    return {
      ...a,
      tools: a.tools.filter((t) => tools.has(t)),
      ...(reachable.length > 0 ? { peers: reachable } : {})
    }
  })
}

/** One entry for each obstacle, with every part it stands in the way of. */
const merged = (found: readonly PackBlocker[]): PackBlocker[] => {
  const by = new Map<string, PackBlocker>()
  for (const b of found) {
    const key = JSON.stringify([b.kind, b.setting, b.reason, b.solvedBy])
    const seen = by.get(key)
    const more = b.parts.filter((p) => !seen?.parts.some((q) => q.kind === p.kind && q.id === p.id))
    by.set(key, seen ? { ...seen, parts: [...seen.parts, ...more] } : b)
  }
  return [...by.values()]
}

const KEYED = ["anthropic", "openai"]

/** The keys these jobs need that no secret is bound to. */
export const keysToBind = (
  w: World,
  h: Holdings,
  jobs: readonly Job[],
  bindings: readonly Binding[]
): PackPlan["todo"] => {
  const keys = new Map<string, PackPlan["todo"][number]>()
  const need = (job: Job, slot: string, reason: string) => {
    const seen = keys.get(reason)
    if (!seen?.jobs.includes(job.id)) {
      keys.set(reason, { kind: "bind_key", slot, reason, jobs: [...(seen?.jobs ?? []), job.id] })
    }
  }
  for (const job of jobs) {
    const lead = w.made.get(job.agentId)
    const team = [lead, ...(lead?.team ?? []).map((id) => w.made.get(id))].flatMap((a) => a ?? [])
    const bound = (slot: string) =>
      resolve(h.inputs.scopes, bindings, { tenant: w.tenant, jobId: job.id }, slot).effective
    for (const source of sourcesRead(team.flatMap((a) => a.tools), w.sources)) {
      if (source.kind === "database") {
        const slot = dbSlot(source.id)
        const login = bound(slot)
        if (job.ownDatabaseLogin && login?.level !== "job") {
          need(job, slot, `${job.id} needs a login of its own bound to ${slot}`)
        } else if (!login) need(job, slot, `no secret is bound to ${slot}`)
      }
      for (const slot of source.keySlots) if (!bound(slot)) need(job, slot, `no secret is bound to ${slot}`)
    }
    for (const provider of team.flatMap((a) => a.model.provider ?? [])) {
      const slot = `llm.${provider}.apiKey`
      // The API is not told whether its workers take model keys by scope, so it says when this matters.
      if (KEYED.includes(provider) && !bound(slot)) {
        need(job, slot, `no secret is bound to ${slot}: needed where model keys go by scope (LLM_KEY_SCOPES)`)
      }
    }
  }
  return [...keys.values()]
}

export const toAdmit = (jobs: readonly Job[]): PackPlan["todo"] =>
  jobs.map((j) => ({ kind: "admit_job", reason: `a manager admits ${j.id} before it runs`, jobs: [j.id] }))

/**
 * What is not of this pack and would no longer work: an agent whose tool, skill or team member is going, a job whose agent
 * is. Only what works now is looked at, so nothing is refused for a fault it had already.
 */
const inUse = (now: World, then: World, others: Holdings, jobs: readonly Job[]): readonly PackBlocker[] => {
  const newly = (before: readonly string[], after: readonly string[]) => after.filter((r) => !before.includes(r))
  const broken = (what: string, reasons: readonly string[], solvedBy: PackBlocker["solvedBy"]): PackBlocker[] =>
    reasons.map((r) => ({ kind: "in_use", reason: `${what} would no longer work: ${r}`, parts: [], solvedBy }))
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

/**
 * What changing or taking away these parts interrupts: the jobs, of this pack or not, that are admitted now and would have
 * to be admitted again, and the runs under way that would stop, as after any edit of what their agent is made of.
 */
const interrupted = Effect.fnUntraced(function*(user: User, now: Holdings, touched: readonly Part[]) {
  const keys = new Set(touched.map(keyOf))
  const is = (kind: Part["kind"], id: string) => keys.has(keyOf({ kind, id }))
  const tools = new Set(
    now.inputs.integrations.filter((i) => is("integration", i.id)).flatMap((i) => i.tools.map((t) => t.name))
  )
  const made = new Set(now.made.map((a) => a.id))
  const agents = [
    ...now.made,
    ...now.registered.filter((a) => !made.has(a.id)).map((a) => ({ ...a, tools: a.tools.map((t) => t.name) }))
  ]
  const alone = new Set(
    agents.filter((a) =>
      is("agent", a.id) || a.tools.some((t) => tools.has(t)) || (a.skills ?? []).some((s) => is("skill", s))
    ).map((a) => a.id)
  )
  const affected = new Set(agents.filter((a) => alone.has(a.id) || a.team?.some((m) => alone.has(m))).map((a) => a.id))
  const jobs = keys.size === 0 ? [] : yield* tenantJobContexts(user)
  const runs = affected.size === 0 ? [] : yield* store((s: RunStore) => s.listUnendedRuns())
  return {
    admissions: jobs.filter(({ job, status }) =>
      status === "admitted" && (is("job", job.id) || affected.has(job.agentId))
    ).map(({ job }) => job.id as string),
    // A member's run is part of its lead's.
    runs: runs.filter((r) => r.tenant === user.tenant && r.parent === undefined && affected.has(r.agentId)).length
  }
})

/** The identity of a plan. How many runs are under way is not in it: that changes by itself, and is only for reading. */
const identified = (tenant: TenantId, over: object, plan: Omit<PackPlan, "hash">): PackPlan => ({
  ...plan,
  hash: canonicalHash({ tenant, ...over, ...plan, interrupts: plan.interrupts.admissions })
})

const outsideJobs = (tenant: TenantId, own: ReadonlySet<string>) =>
  Effect.map(tenantJobs(tenant), (all) => all.filter((j) => !own.has(keyOf(part("job")(j)))))

export type Settings = Readonly<Record<string, unknown>>

/**
 * What a tenant that has this pack, or not, would have after installing it with these settings: the parts to write, those
 * to take away, and all that stands in the way.
 */
export const planInstall = Effect.fnUntraced(function*(user: User, found: Offered, settings: Settings, at: string) {
  const { origin, pack } = found
  const unknown = Object.keys(settings).find((name) => !pack.settings.some((s) => s.id === name))
  if (unknown !== undefined) {
    return yield* Effect.fail(new BadRequest({ reason: `${pack.id} has no setting ${unknown}` }))
  }

  const { parts, problems } = applySettings(pack, settings)
  const { drafted, refused } = yield* draft(user, parts, at)
  const installs = yield* store((s: PackStore) => s.listPackInstalls(user.tenant))
  const before = installs.find((i) => i.packId === pack.id)
  const own = new Set((before?.parts ?? []).map(keyOf))
  const now = yield* holdings(user.tenant)
  const others = without(now, before?.parts ?? [])
  const then = adding(others, drafted)
  const complete = worldOf(user.tenant, then)
  const agents = withoutMissing(complete, drafted.agents)
  const world: World = { ...complete, made: new Map([...complete.made, ...agents.map((a) => [a.id, a] as const)]) }

  const partOf = (s: PackSetting): Part[] => {
    const of = settingTarget(s)
    if (of === undefined) return drafted.agents.map(part("agent"))
    return s.kind === "address" || s.kind === "key"
      ? [{ kind: "integration", id: of }]
      : drafted.jobs.filter((_, i) => parts.jobs[i]?.id === of).map(part("job"))
  }
  /** Is what this part says there still the pack's example, because the tenant's value is missing or wrong? */
  const unsettled = (kind: PackSetting["kind"], of: Part) =>
    problems.some((p) => p.setting.kind === kind && partOf(p.setting).some((x) => x.id === of.id))

  const keys = yield* keysOf(user.tenant)
  /** Who can change what the pack itself says. */
  const author = origin === "file" ? "tenant_admin" : "platform"
  const same = before?.hash === pack.hash && canonicalHash(before.settings) === canonicalHash(settings)
  const blockers = same
    // There is nothing to do then, so nothing else is worth saying.
    ? [{
      kind: "installed" as const,
      reason: "this pack is installed, with these settings",
      parts: [],
      solvedBy: "tenant_admin" as const
    }]
    : merged([
      // One in git was held to the rules of this release at the start; a file, when it was uploaded.
      ...(origin === "file" ? yield* packProblems(pack) : []).map((reason): PackBlocker => ({
        kind: "rule",
        reason,
        parts: [],
        solvedBy: author
      })),
      ...refused.map((r): PackBlocker => ({
        kind: "rule",
        reason: r.reason,
        parts: [part("integration")(r)],
        solvedBy: author
      })),
      ...problems.map(({ reason, setting }): PackBlocker => ({
        kind: "setting",
        setting: setting.id,
        reason,
        parts: partOf(setting),
        solvedBy: "tenant_admin"
      })),
      ...(yield* takenIds(user.tenant, others, drafted, installs, own)),
      ...drafted.jobs.filter((j) => !Schema.is(JobSchema.fields.id)(j.id)).map((j): PackBlocker => ({
        kind: "limit",
        reason: `${j.id} cannot be a job's id: at most 63 lower case letters, digits and dashes`,
        parts: [part("job")(j)],
        solvedBy: author
      })),
      ...(then.inputs.madeSkills.length > MAX_TENANT_SKILLS && drafted.skills.length > 0
        ? [{
          kind: "limit" as const,
          reason: `no more than ${MAX_TENANT_SKILLS} skills`,
          parts: drafted.skills.map(part("skill")),
          solvedBy: "tenant_admin" as const
        }]
        : []),
      ...drafted.integrations.flatMap((i): PackBlocker[] => {
        const of = part("integration")(i)
        // Never a line for scopes.json that sends a key to the example's address.
        if (!i.subscription || unsettled("address", of) || unsettled("key", of)) return []
        const { secret } = i.subscription
        const host = new URL(i.baseUrl).hostname
        return permitted(keys, secret, host) ? [] : [{
          kind: "key",
          reason: `the secret ${secret} may not be sent to ${host}`,
          parts: [of],
          solvedBy: "platform",
          scopes: line("apiKeys", { [secret]: [host] })
        }]
      }),
      ...drafted.integrations.flatMap((i) =>
        offeredElsewhere(world.sources, i).map((reason): PackBlocker => ({
          kind: "tool",
          reason,
          parts: [part("integration")(i)],
          solvedBy: "tenant_admin"
        }))
      ),
      ...missing(pack, then, world),
      ...agents.flatMap((a) =>
        [...specProblems(world, a), ...(a.team ? teamProblems(world, [a]) : [])].map((reason): PackBlocker => ({
          kind: "rule",
          reason,
          parts: [part("agent")(a)],
          solvedBy: author
        }))
      ),
      ...drafted.jobs.flatMap((j) =>
        jobProblems(world, j).flatMap((p): PackBlocker[] => {
          const found = { reason: p.reason, parts: [part("job")(j)], solvedBy: "platform" as const }
          if (p.kind === "a2a_client") {
            const secret = "<the secret that holds its token>"
            return [{ ...found, kind: p.kind, scopes: line("a2aClients", { [p.name]: secret }) }]
          }
          if (p.kind === "hook_secret") {
            return unsettled("hook_secret", part("job")(j))
              ? []
              : [{ ...found, kind: p.kind, scopes: line("hookSecrets", [p.name]) }]
          }
          return [{ ...found, kind: "rule", solvedBy: author }]
        })
      ),
      ...(before
        ? inUse(worldOf(user.tenant, now), world, others, yield* outsideJobs(user.tenant, own))
        : [])
    ])

  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const versions = new Map((before?.parts ?? []).map((p) => [keyOf(p), p.version]))
  const written = [
    ...drafted.integrations.map((i) => ({
      ...part("integration")(i),
      name: i.title,
      version: integrationVersion(i).hash
    })),
    ...drafted.skills.map((s) => ({ ...part("skill")(s), name: s.id, version: skillVersion(s.skill).hash })),
    ...drafted.agents.map((a) => ({ ...part("agent")(a), name: a.name, version: agentVersion(a).hash })),
    ...drafted.jobs.map((j) => ({ ...part("job")(j), name: j.name, version: jobVersion(j).hash }))
  ].map((p) => {
    const was = versions.get(keyOf(p))
    return {
      ...p,
      change: was === undefined ? "add" as const : was === p.version ? "same" as const : "change" as const
    }
  })
  const kept = new Set(written.map(keyOf))
  const removed = (before?.parts ?? []).filter((p) => !kept.has(keyOf(p)))
  const interrupts = yield* interrupted(user, now, [...written.filter((p) => p.change === "change"), ...removed])
  const admitted = new Set(
    before
      ? (yield* tenantJobContexts(user)).filter((c) => c.status === "admitted").map((c) => c.job.id as string)
      : []
  )
  /** What this agent or skill is told now, when that is something else. */
  const was = (text: string, told: string | undefined) => told === undefined || told === text ? {} : { was: told }
  const plan = identified(
    user.tenant,
    { before, settings },
    {
      pack: { id: pack.id, title: pack.title, version: pack.version, hash: pack.hash, origin },
      ...(before ? { installed: { version: before.version, hash: before.hash, origin: before.origin } } : {}),
      parts: [...written, ...removed.map(removal)],
      texts: [
        ...drafted.skills.map(({ id, skill: { text } }) => ({
          kind: "skill" as const,
          id,
          text,
          ...(own.has(keyOf({ kind: "skill", id }))
            ? was(text, now.inputs.madeSkills.find((s) => s.id === id)?.skill.text)
            : {})
        })),
        ...drafted.agents.map(({ id, instructions: text }) => ({
          kind: "agent" as const,
          id,
          text,
          ...(own.has(keyOf({ kind: "agent", id })) ? was(text, now.made.find((a) => a.id === id)?.instructions) : {})
        }))
      ],
      blockers,
      todo: [
        ...keysToBind(world, then, drafted.jobs, bindings),
        ...toAdmit(drafted.jobs.filter((j) => !admitted.has(j.id) || interrupts.admissions.includes(j.id)))
      ],
      interrupts
    }
  )
  return { before, drafted, plan, removed }
})

const removal = ({ id, kind, version }: PackInstall["parts"][number]) => ({
  kind,
  id,
  name: id,
  version,
  change: "remove" as const
})

/** What a tenant would have without this pack: none of its parts, unless something else needs one. */
export const planRemoval = Effect.fnUntraced(function*(user: User, before: PackInstall) {
  const own = new Set(before.parts.map(keyOf))
  const now = yield* holdings(user.tenant)
  const others = without(now, before.parts)
  const { hash, origin, packId: id, title, version } = before
  return identified(
    user.tenant,
    { before },
    {
      pack: { id, title, version, hash, origin },
      installed: { version, hash, origin },
      parts: before.parts.map(removal),
      texts: [],
      blockers: merged(
        inUse(
          worldOf(user.tenant, now),
          worldOf(user.tenant, others),
          others,
          yield* outsideJobs(user.tenant, own)
        )
      ),
      todo: [],
      interrupts: yield* interrupted(user, now, before.parts)
    }
  )
})
