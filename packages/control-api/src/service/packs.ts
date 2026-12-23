import { peerHost } from "@agent-platform/arc-a2a/peers"
import { canonicalHash } from "@agent-platform/arc-runtime"
import {
  type PackBlocker,
  type PackInstall,
  type PackPlan,
  PackSchema,
  type PackSettingView,
  type PacksView,
  type PackUploaded,
  type PackView,
  type TenantId
} from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { packFromZip } from "../catalog/pack-file"
import { packProblems } from "../catalog/packs"
import { nowIso } from "../domain/clock"
import { MAX_TENANT_SKILLS } from "../domain/definition-rules"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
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
import {
  agentVersion,
  integrationVersion,
  jobVersion,
  packVersion,
  skillVersion,
  typedVersion
} from "../domain/versions"
import type {
  ConfigStore,
  DefinitionStore,
  LockStore,
  PackStore,
  PackUpload,
  SkillDefinition,
  VersionStore
} from "../store/store"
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
import { mayReadKeys } from "./config"
import { allowed, filterAllowed, JobsTag, keepVersion, PacksTag, parse, require_, store, StoreTag } from "./core"
import { keysOf, permitted } from "./integrations"
import { reconcileSchedules, tenantJobContexts } from "./jobs"
import { sourcesRead, usablePeers, usableSkills } from "./sources"

// Agent packs (docs/agent-packs-plan.md). A preview puts a pack's parts beside what the tenant has, holds them to the
// rules the console holds its forms to (checks.ts), and says everything that stands in the way at once. It writes
// nothing and grants nothing: what is missing is for a person to give, and it says who. An install makes the preview
// again, and writes every part or none only if it is still the one that was read. A pack comes from git, or from a file
// the tenant uploaded, which only that tenant sees.

const definitions = (user: User) => ({ type: "Definition", id: "-", tenant: user.tenant }) as const
const integrations = (user: User) => ({ type: "Integration", id: "-", tenant: user.tenant }) as const

/** Installing does nothing its admin could not do by hand, so it asks for the same two permissions. */
const mayInstall = (user: User) =>
  Effect.andThen(
    require_(user, "definitions/write", definitions(user)),
    require_(user, "integrations/write", integrations(user))
  )

/** An audit entry about a pack: ids and versions, never what a part says. */
const entry = (user: User, ts: string, what: string) => ({
  runId: "-",
  ts,
  step: "pack",
  outcome: `${user.tenant} pack ${what} by ${user.id}`
})

/** A pack a tenant may install, and where it came from. */
interface Offered {
  readonly pack: Pack
  readonly origin: PackInstall["origin"]
  readonly upload?: Omit<PackUpload, "summary">
}

/** An uploaded pack, as it was kept. None when this release can no longer read it: then it has to be uploaded again. */
const fromUpload = Effect.fnUntraced(function*(upload: PackUpload) {
  const kept = yield* store((s: VersionStore) => s.getVersion(upload.tenant, "pack", upload.hash))
  const version = kept ? yield* Effect.option(typedVersion(kept)) : Option.none()
  if (Option.isSome(version) && version.value.kind === "pack") {
    const { content, hash } = version.value
    return [{ pack: { ...content, hash }, origin: "file", upload } satisfies Offered]
  }
  yield* Effect.logWarning(`the uploaded pack ${upload.id} (${upload.hash}) of ${upload.tenant} cannot be read`)
  return []
})

/** The packs in git, and what the tenant uploaded. One in git wins its id. */
const available = Effect.fnUntraced(function*(tenant: TenantId) {
  const git = (yield* PacksTag).list()
  const uploads = yield* store((s: PackStore) => s.listPackUploads(tenant))
  return {
    git: git.map((pack): Offered => ({ pack, origin: "git" })),
    uploads: uploads.filter((u) => !git.some((p) => p.id === u.id))
  }
})

/** The pack with this id, whole. */
const offered = Effect.fnUntraced(function*(tenant: TenantId, id: string) {
  const { git, uploads } = yield* available(tenant)
  const upload = uploads.find((u) => u.id === id)
  const [found] = upload ? yield* fromUpload(upload) : git.filter((o) => o.pack.id === id)
  return found
})

/** Said for a required one too, whose example is not given as a default. */
const inputType = (example: unknown) => {
  const type = typeof example
  return type === "string" || type === "number" || type === "boolean" ? { type } : {}
}

const settingView = (pack: Pack) => (s: PackSetting): PackSettingView => {
  const of = settingTarget(s)
  const value = s.required ? undefined : defaultOf(pack, s)
  return {
    id: s.id,
    label: s.label,
    kind: s.kind,
    ...(of === undefined ? {} : { of }),
    ...(s.kind === "input" ? { field: s.field, ...inputType(defaultOf(pack, s)) } : {}),
    required: s.required === true,
    ...(value === undefined ? {} : { default: value })
  }
}

const lists = (r: Readonly<Record<string, readonly string[]>>) =>
  Object.fromEntries(Object.entries(r).map(([id, names]) => [id, [...names]]))

const packView = ({ origin, pack: p, upload }: Offered): PackView => ({
  id: p.id,
  title: p.title,
  version: p.version,
  description: p.description,
  hash: p.hash,
  origin,
  ...(upload ? { uploadedBy: upload.uploadedBy, uploadedAt: upload.uploadedAt } : {}),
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

/** Does a summary say all that this release says? One kept before an input said its type does not. */
const says = (p: PackView) => p.settings.every((s) => s.kind !== "input" || s.type !== undefined)

/** An uploaded pack as a list shows it: from the summary kept with it, and from the pack itself only if that is of another release. */
const uploadView = Effect.fnUntraced(function*(upload: PackUpload) {
  const kept = Schema.decodeUnknownOption(PackSchema)(upload.summary, { onExcessProperty: "error" })
  return Option.isSome(kept) && says(kept.value) ? [kept.value] : (yield* fromUpload(upload)).map(packView)
})

/**
 * What the tenant has installed, with what people still have to do for it, as things are now. That says which keys are
 * not bound and which jobs are not admitted, so it is only for those who may read both.
 */
const installed = Effect.fnUntraced(function*(user: User) {
  const installs = yield* store((s: PackStore) => s.listPackInstalls(user.tenant))
  if (installs.length === 0) return []
  const h = yield* holdings(user.tenant)
  const w = worldOf(user.tenant, h)
  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const jobs = yield* tenantJobContexts(user)
  const readable = yield* filterAllowed(jobs, (c) => allowed(user, "jobs/read", c.ref))
  const seesKeys = yield* mayReadKeys(user)
  return installs.map((i) => {
    const ours = ({ job }: { readonly job: Job }) => i.parts.some((p) => p.kind === "job" && p.id === job.id)
    const mine = jobs.filter(ours)
    if (!seesKeys || readable.filter(ours).length < mine.length) return i
    return {
      ...i,
      todo: [
        ...keysToBind(w, h, mine.map((c) => c.job), bindings),
        ...toAdmit(mine.filter((c) => c.status !== "admitted").map((c) => c.job))
      ]
    }
  })
})

export const listPacks = Effect.fn("api.listPacks")(function*(user: User) {
  yield* require_(user, "definitions/read", definitions(user))
  const { git, uploads } = yield* available(user.tenant)
  const own = (yield* Effect.forEach(uploads, uploadView)).flat()
  return {
    packs: [...git.map(packView), ...own].sort((a, b) => a.id.localeCompare(b.id)),
    installed: yield* installed(user),
    canInstall: (yield* allowed(user, "definitions/write", definitions(user))) &&
      (yield* allowed(user, "integrations/write", integrations(user)))
  } satisfies PacksView
})

type Part = PackBlocker["parts"][number]
const part = (kind: Part["kind"]) => (x: { readonly id: string }): Part => ({ kind, id: x.id })

/** A pack's parts as they would be saved for a tenant. An API that could not be is left out, and why is in `refused`. */
interface Drafted {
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

const takenIds = Effect.fnUntraced(function*(
  tenant: TenantId,
  now: Holdings,
  d: Drafted,
  installs: readonly PackInstall[]
) {
  const { dataSources, integrations, madeSkills, plugins, scopes, skills } = now.inputs
  const gitSkills = usableSkills(tenant, scopes, skills, []).map((s) => s.skill.id)
  const gitJobs = yield* JobsTag
  // A job's id is one across tenants, so another tenant's counts too. It is not said whose it is.
  const jobs = yield* store((s: DefinitionStore) => s.listAllJobDefinitions())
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

/** The keys these jobs need that no secret is bound to. */
const keysToBind = (w: World, h: Holdings, jobs: readonly Job[], bindings: readonly Binding[]): PackPlan["todo"] => {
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

const toAdmit = (jobs: readonly Job[]): PackPlan["todo"] =>
  jobs.map((j) => ({ kind: "admit_job", reason: `a manager admits ${j.id} before it runs`, jobs: [j.id] }))

type Settings = Readonly<Record<string, unknown>>

/** What installing this pack with these settings would do, and the parts it would write. */
const prepared = Effect.fnUntraced(function*(user: User, id: string, settings: Settings, at: string) {
  const found = yield* offered(user.tenant, id)
  if (!found) return yield* Effect.fail(new NotFound())
  const { origin, pack } = found
  const unknown = Object.keys(settings).find((name) => !pack.settings.some((s) => s.id === name))
  if (unknown !== undefined) {
    return yield* Effect.fail(new BadRequest({ reason: `${pack.id} has no setting ${unknown}` }))
  }

  const { parts, problems } = applySettings(pack, settings)
  const { drafted, refused } = yield* draft(user, parts, at)
  const installs = yield* store((s: PackStore) => s.listPackInstalls(user.tenant))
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
  /** Who can change what the pack itself says. */
  const author = origin === "file" ? "tenant_admin" : "platform"
  const blockers = installs.some((i) => i.packId === pack.id)
    // Every id is taken then, by the pack itself: that is one thing to say, not one for each part.
    ? [{ kind: "installed" as const, reason: "this pack is installed", parts: [], solvedBy: "tenant_admin" as const }]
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
      ...(yield* takenIds(user.tenant, now, drafted, installs)),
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
      )
    ])

  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const plan = {
    pack: { id: pack.id, title: pack.title, version: pack.version, hash: pack.hash, origin },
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
    texts: [
      ...drafted.skills.map(({ id, skill }) => ({ kind: "skill" as const, id, text: skill.text })),
      ...drafted.agents.map(({ id, instructions }) => ({ kind: "agent" as const, id, text: instructions }))
    ],
    blockers,
    todo: [...keysToBind(world, then, drafted.jobs, bindings), ...toAdmit(drafted.jobs)]
  } satisfies Omit<PackPlan, "hash">
  return {
    pack,
    drafted,
    plan: { ...plan, hash: canonicalHash({ tenant: user.tenant, ...plan }) } satisfies PackPlan
  }
})

const SettingsBody = Schema.Record(Schema.String, Schema.Unknown)
const PlanBody = Schema.Struct({ settings: SettingsBody })

export const planPack = Effect.fn("api.planPack")(function*(user: User, id: string, body: unknown) {
  yield* mayInstall(user)
  const { settings } = yield* parse(PlanBody, body)
  return (yield* prepared(user, id, settings, yield* nowIso)).plan
})

const InstallBody = Schema.Struct({
  settings: SettingsBody,
  /** The hash of the preview that was read. Required: without it, what is installed might not be what was read. */
  plan: Schema.NonEmptyString
})

/**
 * Installs what was previewed: every part, the record of the pack and the audit entry, or nothing. Nothing runs yet, as a
 * manager admits each job.
 */
export const installPack = Effect.fn("api.installPack")(function*(user: User, id: string, body: unknown) {
  yield* mayInstall(user)
  const { plan: read, settings } = yield* parse(InstallBody, body)
  const locks: LockStore = yield* StoreTag
  // One at a time for a tenant, so that nothing of another pack comes between the check and the write.
  yield* locks.withLock(
    `pack:${user.tenant}`,
    Effect.gen(function*() {
      const at = yield* nowIso
      const { drafted, pack, plan } = yield* prepared(user, id, settings, at)
      if (plan.hash !== read) {
        return yield* Effect.fail(new Conflict({ reason: "something changed since the preview: read it again" }))
      }
      const [blocker] = plan.blockers
      if (blocker) {
        return yield* Effect.fail(new Conflict({ reason: `this cannot be installed yet: ${blocker.reason}` }))
      }
      // Before anything points at them. One that is left behind by an install that fails does no harm.
      yield* Effect.forEach(
        [
          packVersion(pack),
          ...drafted.integrations.map(integrationVersion),
          ...drafted.skills.map((s) => skillVersion(s.skill)),
          ...drafted.agents.map(agentVersion),
          ...drafted.jobs.map(jobVersion)
        ],
        (v) => keepVersion(user.tenant, user.id, v),
        { discard: true }
      )
      const by = { tenant: user.tenant, createdBy: user.id, createdAt: at }
      const { hash, origin, title, version } = plan.pack
      const written = yield* store((s: PackStore) =>
        s.installPack({
          install: {
            tenant: user.tenant,
            packId: pack.id,
            title,
            version,
            hash,
            origin,
            settings,
            parts: plan.parts.map((p) => ({ kind: p.kind, id: p.id, version: p.version })),
            installedBy: user.id,
            installedAt: at
          },
          integrations: drafted.integrations,
          skills: drafted.skills,
          agents: drafted.agents.map((spec) => ({ id: spec.id, spec, ...by })),
          jobs: drafted.jobs.map((job) => ({ id: job.id, job, ...by })),
          audit: entry(
            user,
            at,
            `${pack.id} installed from ${origin} (${hash}: ${plan.parts.map((p) => `${p.kind} ${p.id}`).join(", ")})`
          )
        })
      )
      if (!written) {
        return yield* Effect.fail(new Conflict({ reason: "an id was taken since the preview: read it again" }))
      }
    })
  )
  // The pack is installed whatever Temporal says now: what is owed is made good later (SchedulesTag).
  yield* Effect.catch(
    reconcileSchedules,
    (e) => Effect.logWarning("the schedules could not be checked after installing a pack", e)
  )
  return { ok: true }
})

/** Its parts become ordinary definitions, to change or delete by hand, and there are no more upgrades. */
export const detachPack = Effect.fn("api.detachPack")(function*(user: User, id: string) {
  yield* mayInstall(user)
  const audit = entry(user, yield* nowIso, `${id} detached`)
  if (!(yield* store((s: PackStore) => s.detachPack(user.tenant, id, audit)))) return yield* Effect.fail(new NotFound())
  return { ok: true }
})

const MAX_UPLOADED_PACKS = 20

/** Keeps a pack from a file, for this tenant only. It installs nothing: that is previewed and done as for one in git. */
export const uploadPack = Effect.fn("api.uploadPack")(function*(user: User, file: Uint8Array) {
  yield* mayInstall(user)
  const pack = yield* Effect.mapError(packFromZip(file), (e) => new BadRequest({ reason: e.message }))
  if ((yield* PacksTag).list().some((p) => p.id === pack.id)) {
    return yield* Effect.fail(new Conflict({ reason: `${pack.id} is a pack in git` }))
  }
  const { hash, id } = pack
  const uploads = yield* store((s: PackStore) => s.listPackUploads(user.tenant))
  const before = uploads.find((u) => u.id === id)
  if (before?.hash === hash) return { id, hash } satisfies PackUploaded
  if (!before && uploads.length >= MAX_UPLOADED_PACKS) {
    return yield* Effect.fail(new BadRequest({ reason: `no more than ${MAX_UPLOADED_PACKS} uploaded packs` }))
  }
  yield* keepVersion(user.tenant, user.id, packVersion(pack))
  const at = yield* nowIso
  const upload = { tenant: user.tenant, id, hash, uploadedBy: user.id, uploadedAt: at }
  const summary = packView({ pack, origin: "file", upload })
  yield* store((s: PackStore) => s.putPackUpload({ ...upload, summary }, entry(user, at, `${id} uploaded (${hash})`)))
  return { id, hash } satisfies PackUploaded
})

/** Takes an uploaded pack off the list. One that is installed stays installed, and its versions are kept. */
export const deletePackFile = Effect.fn("api.deletePackFile")(function*(user: User, id: string) {
  yield* mayInstall(user)
  const audit = entry(user, yield* nowIso, `${id} file removed`)
  if (!(yield* store((s: PackStore) => s.deletePackUpload(user.tenant, id, audit)))) {
    return yield* Effect.fail(new NotFound())
  }
  return { ok: true }
})
