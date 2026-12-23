import { peerHost } from "@agent-platform/arc-a2a/peers"
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { PackBlocker, PackPlan, PackSettingView, PacksView, PackView, TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { nowIso } from "../domain/clock"
import { MAX_TENANT_SKILLS } from "../domain/definition-rules"
import { BadRequest, NotFound } from "../domain/errors"
import { draftRequest } from "../domain/integration-request"
import { type Job, JobSchema } from "../domain/jobs"
import {
  applySettings,
  defaultOf,
  inOrder,
  installedJob,
  type Pack,
  type PackParts,
  type PackSetting,
  settingTarget
} from "../domain/packs"
import { dbSlot, resolve } from "../domain/scopes"
import type { ApiIntegration, Binding, User } from "../domain/types"
import { agentVersion, integrationVersion, jobVersion, skillVersion } from "../domain/versions"
import type { ConfigStore, DefinitionStore, SkillDefinition } from "../store/store"
import {
  type Holdings,
  holdings,
  jobProblems,
  offeredElsewhere,
  offeredTools,
  offeredTwice,
  reviewedId,
  specProblems,
  teamProblems,
  type World,
  worldOf
} from "./checks"
import { allowed, JobsTag, PacksTag, parse, require_, store } from "./core"
import { keysOf, permitted } from "./integrations"
import { sourcesRead, usablePeers, usableSkills } from "./sources"

// Agent packs (docs/agent-packs-plan.md). A preview puts a pack's parts beside what the tenant has, holds them to the
// rules the console holds its forms to (checks.ts), and says everything that stands in the way at once. It writes
// nothing and grants nothing: what is missing is for a person to give, and it says who.

const definitions = (user: User) => ({ type: "Definition", id: "-", tenant: user.tenant }) as const
const integrations = (user: User) => ({ type: "Integration", id: "-", tenant: user.tenant }) as const

const settingView = (pack: Pack) => (s: PackSetting): PackSettingView => {
  const of = settingTarget(s)
  const value = s.required ? undefined : defaultOf(pack, s)
  return {
    id: s.id,
    label: s.label,
    kind: s.kind,
    ...(of === undefined ? {} : { of }),
    ...(s.kind === "input" ? { field: s.field } : {}),
    required: s.required === true,
    ...(value === undefined ? {} : { default: value })
  }
}

const lists = (r: Readonly<Record<string, readonly string[]>>) =>
  Object.fromEntries(Object.entries(r).map(([id, names]) => [id, [...names]]))

const packView = (p: Pack): PackView => ({
  id: p.id,
  title: p.title,
  version: p.version,
  description: p.description,
  hash: p.hash,
  parts: [
    ...p.integrations.map(({ id }) => ({ kind: "integration" as const, id, name: id })),
    ...p.skills.map(({ id }) => ({ kind: "skill" as const, id, name: id })),
    ...inOrder(p.agents).map(({ id, name }) => ({ kind: "agent" as const, id, name })),
    ...p.jobs.map(({ id, name }) => ({ kind: "job" as const, id, name }))
  ],
  settings: p.settings.map(settingView(p)),
  requires: {
    servers: lists(p.requires.servers),
    databases: lists(p.requires.databases),
    peers: [...p.requires.peers],
    tools: [...p.requires.tools]
  }
})

export const listPacks = Effect.fn("api.listPacks")(function*(user: User) {
  yield* require_(user, "definitions/read", definitions(user))
  return {
    packs: (yield* PacksTag).list().map(packView),
    canInstall: (yield* allowed(user, "definitions/write", definitions(user))) &&
      (yield* allowed(user, "integrations/write", integrations(user)))
  } satisfies PacksView
})

type Part = PackBlocker["parts"][number]
const part = (kind: Part["kind"]) => (x: { readonly id: string }): Part => ({ kind, id: x.id })

/** A pack's parts as they would be saved for a tenant. */
interface Drafted {
  readonly integrations: readonly ApiIntegration[]
  readonly skills: readonly SkillDefinition[]
  readonly agents: PackParts["agents"]
  readonly jobs: readonly Job[]
}

const draft = Effect.fnUntraced(function*(user: User, parts: PackParts) {
  const by = { tenant: user.tenant, createdBy: user.id, createdAt: yield* nowIso }
  return {
    integrations: yield* Effect.forEach(
      parts.integrations,
      (i) => Effect.map(draftRequest(i), ({ definition: _, ...drafted }): ApiIntegration => ({ ...drafted, ...by }))
    ),
    skills: parts.skills.map((skill) => ({ id: skill.id, skill, ...by })),
    agents: inOrder(parts.agents),
    jobs: parts.jobs.map((j) => installedJob(user.tenant, j))
  } satisfies Drafted
})

/** What the tenant has with the pack's parts in it. A part takes the place of one with its id, which is reported. */
const adding = (h: Holdings, d: Drafted): Holdings => {
  const without = <A extends { readonly id: string }>(
    all: readonly A[],
    ours: ReadonlyArray<{ readonly id: string }>
  ) => all.filter((x) => !ours.some((o) => o.id === x.id))
  return {
    ...h,
    inputs: {
      ...h.inputs,
      integrations: [...without(h.inputs.integrations, d.integrations), ...d.integrations],
      madeSkills: [...without(h.inputs.madeSkills, d.skills), ...d.skills]
    },
    made: [...without(h.made, d.agents), ...d.agents]
  }
}

/** One line of JSON to put under the tenant in scopes.json, beside what is there. */
const line = (key: string, value: unknown) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`

const takenIds = Effect.fnUntraced(function*(tenant: TenantId, now: Holdings, d: Drafted) {
  const { dataSources, integrations, madeSkills, plugins, scopes, skills } = now.inputs
  const gitSkills = usableSkills(tenant, scopes, skills, []).map((s) => s.skill.id)
  const gitJobs = yield* JobsTag
  // A job's id is one across tenants, so another tenant's counts too. It is not said whose it is.
  const jobs = yield* store((s: DefinitionStore) => s.listAllJobDefinitions())
  const taken = (of: Part, reason: string, solvedBy: PackBlocker["solvedBy"]): PackBlocker => ({
    kind: "id_taken",
    reason,
    parts: [of],
    solvedBy
  })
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
      now.made.some((x) => x.id === a.id)
        ? [taken(part("agent")(a), "an agent with this id already exists", "tenant_admin")]
        // Registered by a worker and not made here: one of those in git.
        : now.registered.some((x) => x.id === a.id)
        ? [taken(part("agent")(a), "an agent in git has this id", "platform")]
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

/** What people do once the pack is there: keys no secret is bound to, and a manager's admission of each job. */
const todoOf = (w: World, h: Holdings, d: Drafted, bindings: readonly Binding[]): PackPlan["todo"] => {
  const keys = new Map<string, PackPlan["todo"][number]>()
  const need = (job: Job, slot: string, reason: string) => {
    const seen = keys.get(reason)
    if (!seen?.jobs.includes(job.id)) {
      keys.set(reason, { kind: "bind_key", slot, reason, jobs: [...(seen?.jobs ?? []), job.id] })
    }
  }
  for (const job of d.jobs) {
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
  return [
    ...keys.values(),
    ...d.jobs.map((j) => ({
      kind: "admit_job" as const,
      reason: `a manager admits ${j.id} before it runs`,
      jobs: [j.id]
    }))
  ]
}

const PlanBody = Schema.Struct({ settings: Schema.Record(Schema.String, Schema.Unknown) })

export const planPack = Effect.fn("api.planPack")(function*(user: User, id: string, body: unknown) {
  // Installing does nothing its admin could not do by hand, so it asks for the same two permissions.
  yield* require_(user, "definitions/write", definitions(user))
  yield* require_(user, "integrations/write", integrations(user))
  const pack = (yield* PacksTag).list().find((p) => p.id === id)
  if (!pack) return yield* Effect.fail(new NotFound())
  const { settings } = yield* parse(PlanBody, body)
  const unknown = Object.keys(settings).find((name) => !pack.settings.some((s) => s.id === name))
  if (unknown !== undefined) {
    return yield* Effect.fail(new BadRequest({ reason: `${pack.id} has no setting ${unknown}` }))
  }

  const { parts, problems } = applySettings(pack, settings)
  const drafted = yield* draft(user, parts)
  const now = yield* holdings(user.tenant)
  const then = adding(now, drafted)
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
  const blockers = merged([
    ...problems.map(({ reason, setting }): PackBlocker => ({
      kind: "setting",
      setting: setting.id,
      reason,
      parts: partOf(setting),
      solvedBy: "tenant_admin"
    })),
    ...(yield* takenIds(user.tenant, now, drafted)),
    ...drafted.jobs.filter((j) => !Schema.is(JobSchema.fields.id)(j.id)).map((j): PackBlocker => ({
      kind: "limit",
      reason: `${j.id} cannot be a job's id: at most 63 lower case letters, digits and dashes`,
      parts: [part("job")(j)],
      solvedBy: "platform"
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
        solvedBy: "platform"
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
        return [{ ...found, kind: "rule" }]
      })
    )
  ])

  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const plan = {
    pack: { id: pack.id, title: pack.title, version: pack.version, hash: pack.hash },
    parts: [
      ...drafted.integrations.map((i) => ({
        ...part("integration")(i),
        name: i.title,
        version: integrationVersion(i).hash
      })),
      ...drafted.skills.map((s) => ({ ...part("skill")(s), name: s.id, version: skillVersion(s.skill).hash })),
      ...drafted.agents.map((a) => ({ ...part("agent")(a), name: a.name, version: agentVersion(a).hash })),
      ...drafted.jobs.map((j) => ({ ...part("job")(j), name: j.name, version: jobVersion(j).hash }))
    ],
    blockers,
    todo: todoOf(world, then, drafted, bindings)
  }
  return { ...plan, hash: canonicalHash({ tenant: user.tenant, ...plan }) } satisfies PackPlan
})
