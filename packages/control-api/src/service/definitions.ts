import { peerHost } from "@agent-platform/arc-a2a/peers"
import { type AgentSpec, decodeSpec, specHash } from "@agent-platform/arc-llm"
import type { JobId, TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { jobLimits, MAX_TENANT_SKILLS, skillProblem } from "../domain/definition-rules"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import { runId as makeRunId } from "../domain/ids"
import { type Job, jobHash, JobSchema, JobTestSchema } from "../domain/jobs"
import type { Agent, DefinitionKind, DefinitionsView, User, VersionInfo } from "../domain/types"
import { agentVersion, jobVersion, skillVersion } from "../domain/versions"
import type {
  AgentDefinition,
  AuditStore,
  DefinitionStore,
  JobDefinition,
  SkillDefinition,
  VersionStore
} from "../store/store"
import {
  jobProblems,
  offeredTools,
  partOfPack,
  requireNotOfPack,
  savedWorld,
  specProblems,
  teamProblems
} from "./checks"
import {
  allowed,
  ControllerTag,
  JobsTag,
  keepStarted,
  keepVersion,
  MAX_MESSAGE,
  oneAtATime,
  parse,
  PeersTag,
  require_,
  requireSkillsServed,
  ScopesTag,
  SkillsTag,
  store,
  tenantJobs,
  tenantSkills,
  tenantSources,
  thenSchedules,
  usablePeers
} from "./index"
import { requireRoom } from "./turns"

// Agents and jobs a tenant administrator writes in the console, stored by the platform instead of git. Nothing reviews
// them on the way in, so what protects a run is the manager's admission: it covers the agent, the APIs it reads and the
// job itself. That is why creating is strict and deleting never leaves an admission behind.

const ref = (user: User, id: string): ResourceRef => ({ type: "Definition", id, tenant: user.tenant })

const audit = (user: User, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendAudit({ runId: "-", ts, step: "definition", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

const bad = (reason: string) => Effect.fail(new BadRequest({ reason }))

/**
 * The agents that name a skill. One saved in the console is what its saved spec says, not what a worker last reported,
 * which stays as it was until a worker serves the new spec.
 */
const readersOf = (skill: string, made: ReadonlyArray<AgentDefinition>, registered: ReadonlyArray<Agent>) => {
  const saved = new Set(made.map((d) => d.id))
  return [
    ...made.filter((d) => d.spec.skills?.includes(skill)).map((d) => d.id),
    ...registered.filter((a) => !saved.has(a.id) && a.skills?.includes(skill)).map((a) => a.id)
  ].sort()
}

export const listDefinitions = Effect.fn("api.listDefinitions")(function*(user: User) {
  yield* require_(user, "definitions/read", ref(user, "-"))
  const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
  const registered = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const { tools } = offeredTools(yield* tenantSources(user.tenant))
  const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
  const usable = yield* tenantSkills(user.tenant)
  const ofPack = yield* partOfPack(user.tenant)
  return {
    skills: usable.map(({ skill, origin }) => {
      const d = origin === "console" ? written.find((x) => x.id === skill.id) : undefined
      return {
        ...skill,
        origin,
        version: skillVersion(skill).hash,
        usedBy: readersOf(skill.id, made, registered),
        ...(d
          ? { createdBy: d.createdBy, ...(d.updatedBy ? { updatedBy: d.updatedBy } : {}), ...ofPack("skill", d.id) }
          : {})
      }
    }).sort((a, b) => a.id.localeCompare(b.id)),
    agents: made.map((d) => ({
      id: d.id,
      spec: d.spec,
      version: specHash(d.spec),
      createdBy: d.createdBy,
      createdAt: d.createdAt,
      ...(d.updatedBy ? { updatedBy: d.updatedBy, updatedAt: d.updatedAt } : {}),
      // Has a worker picked up exactly this version?
      ready: registered.some((a) => a.id === d.id && a.specHash === specHash(d.spec)),
      ...ofPack("agent", d.id)
    })),
    agentIds: [...new Set([...made.map((d) => d.id), ...registered.map((a) => a.id)])].sort(),
    chatAgentIds: [
      ...new Set([
        ...made.filter((d) => d.spec.conversation === true).map((d) => d.id),
        ...registered.filter((a) => a.conversation === true).map((a) => a.id)
      ])
    ].sort(),
    // A skill's source offers no tool, so none of these comes from one.
    tools: tools.flatMap((t) =>
      t.source.kind === "skill" || t.source.kind === "peer" ? [] : [{
        name: t.name,
        description: t.description,
        classification: t.classification,
        ...(t.writes ? { writes: true } : {}),
        source: t.source.kind,
        sourceId: t.source.id
      }]
    ),
    canCreate: yield* allowed(user, "definitions/write", ref(user, "-")),
    canTry: yield* allowed(user, "agents/try", ref(user, "-")),
    hookSecrets: [...((yield* ScopesTag).tenants[user.tenant]?.hookSecrets ?? [])],
    peers: usablePeers(user.tenant, yield* ScopesTag, yield* PeersTag).map((p) => ({
      id: p.id,
      description: p.description,
      host: peerHost(p.card) ?? "",
      classification: p.classification
    })),
    a2aClients: Object.keys((yield* ScopesTag).tenants[user.tenant]?.a2aClients ?? {})
  } satisfies DefinitionsView
})

/** A spec as the form sent it: decoded, within limits, and using only tools one of the tenant's sources offers. */
const checkedSpec = (tenant: TenantId, body: unknown) =>
  Effect.gen(function*() {
    const spec = yield* Effect.mapError(decodeSpec(body), (e) => new BadRequest({ reason: e.reason }))
    const saved = yield* savedWorld(tenant)
    const world = { ...saved, made: new Map([...saved.made, [spec.id, spec]]) }
    // Its own team, and every team it is in: a change to a member must not break what a lead was saved with.
    const teams = [...world.made.values()].filter((s) => s.team && (s.id === spec.id || s.team.includes(spec.id)))
    const problem = specProblems(world, spec)[0] ?? teamProblems(world, teams)[0]
    return problem ? yield* bad(problem) : spec
  })

const describe = (spec: AgentSpec) => `spec ${specHash(spec)}; tools ${spec.tools.join(",")}; model ${spec.model.id}`

export const createAgent = Effect.fn("api.createAgent")(function*(user: User, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, "-"))
  const spec = yield* checkedSpec(user.tenant, body)
  // An id a worker already registered belongs to an agent in git: the console one would never be served.
  const registered = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const taken = new Conflict({ reason: "an agent with this id already exists" })
  const written = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
  if (registered.some((a) => a.id === spec.id) || written.some((d) => d.id === spec.id)) {
    return yield* Effect.fail(taken)
  }
  yield* keepVersion(user.tenant, user.id, agentVersion(spec))
  const at = yield* nowIso
  const made: AgentDefinition = { tenant: user.tenant, id: spec.id, spec, createdBy: user.id, createdAt: at }
  if (!(yield* store((s: DefinitionStore) => s.insertAgentDefinition(made)))) return yield* Effect.fail(taken)
  // The hash ties this entry to the runs of the agent, which carry it.
  yield* audit(user, `agent ${spec.id} created (${describe(spec)})`, at)
  return { ok: true }
}, oneAtATime)

/**
 * Saves an agent again under its id: a new version. Its jobs' admissions go stale once a worker serves it, as for any
 * change, so a manager admits again before it runs for them.
 */
export const updateAgent = Effect.fn("api.updateAgent")(function*(user: User, id: string, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, id))
  const spec = yield* checkedSpec(user.tenant, body)
  if (spec.id !== id) return yield* bad("the id cannot change: make a new agent instead")
  const saved = (yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))).find((d) => d.id === id)
  if (!saved) {
    const inGit = (yield* store((s: DefinitionStore) => s.listAgents(user.tenant))).some((a) => a.id === id)
    return yield* Effect.fail(inGit ? new Conflict({ reason: "this agent is defined in git" }) : new NotFound())
  }
  if (specHash(saved.spec) === specHash(spec)) return { ok: true }
  yield* requireNotOfPack(user.tenant, "agent", id)
  yield* keepVersion(user.tenant, user.id, agentVersion(spec))
  const at = yield* nowIso
  if (
    !(yield* store((s: DefinitionStore) =>
      s.updateAgentDefinition({ ...saved, spec, updatedBy: user.id, updatedAt: at })
    ))
  ) {
    return yield* Effect.fail(new NotFound()) // deleted meanwhile
  }
  yield* audit(user, `agent ${id} changed (${describe(spec)})`, at)
  return { ok: true }
}, oneAtATime)

const InputSchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))

/** Limits on the input a form sends, as for a job's. */
const inputProblem = (input: typeof InputSchema.Type): string | undefined => {
  const fields = Object.entries(input)
  if (fields.length > 20) return "no more than 20 input fields"
  if (fields.some(([k, v]) => k.length > 60 || String(v).length > MAX_MESSAGE)) return "an input field is too long"
  return undefined
}

const TryBody = Schema.Struct({ input: InputSchema })

/**
 * Runs an agent as a trial, with the tryer as requester and no job: it reads and asks as any run does and stops at its
 * first write, which is recorded and not made. Held to the version the worker serves now, which for a console agent
 * must be the one saved.
 */
export const tryAgent = Effect.fn("api.tryAgent")(function*(user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  yield* require_(user, "agents/try", ref(user, id))
  const { input } = yield* parse(TryBody, body)
  const problem = inputProblem(input)
  if (problem) return yield* bad(problem)
  const agent = (yield* store((s: DefinitionStore) => s.listAgents(user.tenant))).find((a) => a.id === id)
  if (!agent) return yield* Effect.fail(new Conflict({ reason: "no worker serves this agent yet" }))
  const saved = (yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))).find((d) => d.id === id)
  if (saved && specHash(saved.spec) !== agent.specHash) {
    return yield* Effect.fail(
      new Conflict({ reason: "the worker has not picked up this version yet: try again shortly" })
    )
  }
  yield* requireSkillsServed(user.tenant, id)
  if (agent.conversation && typeof input.message !== "string") return yield* bad("say something to start (message)")
  const limits = yield* requireRoom(user.tenant)
  const runId = makeRunId(`trial-${id}-${yield* Effect.sync(() => randomUUID())}`)
  const controller = yield* ControllerTag
  yield* controller.start(runId, {
    agentId: id,
    tenant: user.tenant,
    requester: user.id,
    input,
    trial: agent.specHash ? { agent: agent.specHash } : {}
  })
  const at = yield* nowIso
  yield* keepStarted(
    { id: runId, tenant: user.tenant, agentId: id, requester: user.id, startedAt: at, trial: true },
    limits
  )
  yield* store((s: AuditStore) =>
    s.appendAudit({ runId, ts: at, step: "trial.started", outcome: `${id} by ${user.id}` })
  )
  return { runId }
})

/**
 * Takes an agent of git off the list of those a worker registered, which is kept when its file goes: its id is then free,
 * for a pack that brings the agent now, say. Only the registration goes: an agent saved in the console under the same id,
 * and the tests kept of it, are left alone. If a worker still serves the one of git, it is back at that worker's next
 * announcement, within seconds.
 */
export const forgetAgent = Effect.fn("api.forgetAgent")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const agents = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const agent = agents.find((a) => a.id === id)
  if (!agent) return yield* Effect.fail(new NotFound())
  if (agent.source === "console") {
    return yield* Effect.fail(new Conflict({ reason: "this agent was made in the console: delete it there" }))
  }
  // A job's release covers its agent and that agent's team, so without any of them its admission would be stale.
  const leads = new Set(agents.filter((a) => a.team?.includes(id)).map((a) => a.id))
  const job = (yield* tenantJobs(user.tenant)).find((j) => j.agentId === id || leads.has(j.agentId))
  if (job) {
    const how = job.agentId === id ? "" : `, in the team of ${job.agentId}`
    return yield* Effect.fail(new Conflict({ reason: `job ${job.id} uses this agent${how}` }))
  }
  yield* store((s: DefinitionStore) => s.deleteAgent(user.tenant, id))
  yield* audit(user, `agent ${id} of git forgotten`, yield* nowIso)
  return { ok: true }
}, oneAtATime)

export const deleteAgent = Effect.fn("api.deleteAgent")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
  if (!made.some((d) => d.id === id)) return yield* Effect.fail(new NotFound())
  yield* requireNotOfPack(user.tenant, "agent", id)
  // A lead in git may have an agent made here in its team, and only its registration says so. For one made here the
  // definition does: its registration may be of before a change.
  const lead = made.find((d) => d.spec.team?.includes(id)) ??
    (yield* store((s: DefinitionStore) => s.listAgents(user.tenant)))
      .find((a) => a.source !== "console" && a.team?.includes(id))
  if (lead) {
    return yield* Effect.fail(new Conflict({ reason: `${lead.id} has this agent in its team: take it out first` }))
  }
  // Otherwise the agent could be written again under an admission that was given for this one.
  const job = (yield* tenantJobs(user.tenant)).find((j) => j.agentId === id)
  if (job) return yield* Effect.fail(new Conflict({ reason: `job ${job.id} uses this agent: delete that job first` }))
  yield* store((s: DefinitionStore) => s.deleteAgentDefinition(user.tenant, id))
  yield* store((s: DefinitionStore) => s.deleteAgent(user.tenant, id))
  // Its tests go with it, so an agent made again under this id does not inherit them. Their versions are kept.
  const tests = yield* store((s: DefinitionStore) => s.listAgentTests(user.tenant, id))
  yield* Effect.forEach(tests, (t) => store((s: DefinitionStore) => s.deleteAgentTest(user.tenant, id, t.id)), {
    discard: true
  })
  yield* audit(user, `agent ${id} deleted`, yield* nowIso)
  return { ok: true }
}, oneAtATime)

const Overlap = Schema.Literals(["skip", "buffer_one", "allow_all"])
const CreateJob = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agentId: Schema.String,
  input: InputSchema,
  manual: Schema.Boolean,
  concurrentRuns: Schema.optional(Schema.Number),
  // An interval, or a cron line in a timezone. The line is checked here (cron.ts), before Temporal ever sees it.
  schedule: Schema.optional(Schema.Struct({
    every: Schema.optional(Schema.String),
    cron: Schema.optional(Schema.String),
    timezone: Schema.optional(Schema.String),
    overlap: Overlap
  })),
  push: Schema.optional(Schema.Struct({
    format: Schema.Literals(["cloudevents", "stripe"]),
    eventType: Schema.String,
    secret: Schema.String,
    input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
    ratePerMinute: Schema.Number,
    maxConcurrent: Schema.Number
  })),
  a2a: Schema.optional(Schema.Struct({
    clients: Schema.Array(Schema.String),
    input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
    ratePerMinute: Schema.Number,
    maxConcurrent: Schema.Number
  })),
  test: Schema.optional(JobTestSchema)
})

/** A job as the form sent it: decoded, within limits, for an agent the tenant has. */
const checkedJob = (user: User, body: unknown) =>
  Effect.gen(function*() {
    const q = yield* Effect.mapError(
      Schema.decodeUnknownEffect(CreateJob)(body),
      () => new BadRequest({ reason: "invalid body" })
    )
    const problem = jobLimits(q)
    if (problem) return yield* bad(problem)
    const job = yield* Effect.mapError(
      Schema.decodeUnknownEffect(JobSchema)({ ...q, tenant: user.tenant }),
      () => new BadRequest({ reason: "check the id, the name and the interval (for example 1h)" })
    )
    const against = jobProblems(yield* savedWorld(user.tenant), job)[0]
    if (against) return yield* bad(against.reason)
    return job
  })

/**
 * What the form cannot say, as the job has it: a job that came with a pack may be stricter than the form knows, and
 * saving it again must not quietly take that away. A start that is taken out goes with what was said about it.
 */
const keptFrom = (saved: Job, job: Job): Job => {
  const some = <K extends string, V>(key: K, value: V | undefined) =>
    (value === undefined ? {} : { [key]: value }) as { [k in K]?: V }
  return {
    ...job,
    ...some("team", saved.team),
    ...some("ownDatabaseLogin", saved.ownDatabaseLogin),
    ...(job.schedule
      ? { schedule: { ...job.schedule, ...some("startPaused", saved.schedule?.startPaused) } }
      : {}),
    ...(job.push
      ? {
        push: {
          ...job.push,
          ...some("maxStringLength", saved.push?.maxStringLength),
          ...some("maxBodyBytes", saved.push?.maxBodyBytes)
        }
      }
      : {}),
    ...(job.a2a ? { a2a: { ...job.a2a, ...some("maxStringLength", saved.a2a?.maxStringLength) } } : {})
  }
}

export const createJob = Effect.fn("api.createJob")(function*(user: User, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, "-"))
  const job = yield* checkedJob(user, body)
  const taken = new Conflict({ reason: "this job id is already taken" })
  // Schedules are named after the job alone, so an id is used once across git and every tenant.
  if ((yield* JobsTag).some((j) => j.id === job.id)) return yield* Effect.fail(taken)
  if ((yield* tenantJobs(user.tenant)).some((j) => j.id === job.id)) return yield* Effect.fail(taken)
  // An admission left by an earlier job of this id must not carry over to this one.
  yield* store((s: DefinitionStore) => s.deleteAdmission(user.tenant, job.id))
  const at = yield* nowIso
  yield* keepVersion(user.tenant, user.id, jobVersion(job))
  const saved: JobDefinition = { tenant: user.tenant, id: job.id, job, createdBy: user.id, createdAt: at }
  if (!(yield* store((s: DefinitionStore) => s.insertJobDefinition(saved)))) return yield* Effect.fail(taken)
  yield* audit(user, `job ${job.id} created (agent ${job.agentId})`, at)
  return { ok: true }
}, oneAtATime)

/**
 * Saves a job again under its id: a new version, and another release, so its admission is stale and its schedule
 * removed until a manager admits it again.
 */
export const updateJob = Effect.fn("api.updateJob")(
  function*(user: User, id: JobId, body: unknown) {
    yield* require_(user, "definitions/write", ref(user, id))
    const sent = yield* checkedJob(user, body)
    if (sent.id !== id) return yield* bad("the id cannot change: make a new job instead")
    const saved = (yield* store((s: DefinitionStore) => s.listJobDefinitions(user.tenant))).find((d) => d.id === id)
    if (!saved) {
      const inGit = (yield* JobsTag).some((j) => j.tenant === user.tenant && j.id === id)
      return yield* Effect.fail(inGit ? new Conflict({ reason: "this job is defined in git" }) : new NotFound())
    }
    const job = keptFrom(saved.job, sent)
    if (jobHash(saved.job) === jobHash(job)) return { ok: true }
    yield* requireNotOfPack(user.tenant, "job", id)
    yield* keepVersion(user.tenant, user.id, jobVersion(job))
    const at = yield* nowIso
    if (
      !(yield* store((s: DefinitionStore) =>
        s.updateJobDefinition({ ...saved, job, updatedBy: user.id, updatedAt: at })
      ))
    ) {
      return yield* Effect.fail(new NotFound())
    }
    yield* audit(user, `job ${id} changed (agent ${job.agentId})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

export const deleteJob = Effect.fn("api.deleteJob")(
  function*(user: User, id: JobId) {
    yield* require_(user, "definitions/write", ref(user, id))
    const made = yield* store((s: DefinitionStore) => s.listJobDefinitions(user.tenant))
    if (!made.some((d) => d.id === id)) {
      const inGit = (yield* JobsTag).some((j) => j.tenant === user.tenant && j.id === id)
      return yield* Effect.fail(inGit ? new Conflict({ reason: "this job is defined in git" }) : new NotFound())
    }
    yield* requireNotOfPack(user.tenant, "job", id)
    yield* store((s: DefinitionStore) => s.deleteJobDefinition(user.tenant, id))
    yield* store((s: DefinitionStore) => s.deleteAdmission(user.tenant, id))
    yield* audit(user, `job ${id} deleted`, yield* nowIso)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

/** For a worker: what each console agent of its tenant says. */
export const workerAgentDefinitions = Effect.fn("api.workerAgentDefinitions")((tenant: TenantId) =>
  Effect.map(store((s: DefinitionStore) => s.listAgentDefinitions(tenant)), (all) => all.map((d) => d.spec))
)

// ---- Skills ----

// A skill's text is followed as instructions by every agent that names it. It grants no tool and changes no policy, and
// as for agents, the manager's admission is the review: saving one again is another release of those jobs.

const SkillBody = Schema.Struct({ id: Schema.String, description: Schema.String, text: Schema.String })

/** Is this id one of the git skills the tenant has? */
const givenFromGit = (tenant: TenantId, id: string) =>
  Effect.gen(function*() {
    const has = (yield* ScopesTag).tenants[tenant]?.skills ?? []
    return has.includes(id) && (yield* SkillsTag).list().some((s) => s.id === id)
  })

/** A skill as the form sent it: within limits, under an id no git skill of the tenant has. */
const checkedSkill = (tenant: TenantId, body: unknown) =>
  Effect.gen(function*() {
    const q = yield* parse(SkillBody, body)
    const skill = { id: q.id, description: q.description.trim(), text: q.text.trim() }
    const inGit = yield* givenFromGit(tenant, skill.id)
    const problem = skillProblem(skill)
    if (problem) return yield* bad(problem)
    if (inGit) return yield* Effect.fail(new Conflict({ reason: "a skill in git has this id" }))
    return skill
  })

export const createSkill = Effect.fn("api.createSkill")(
  function*(user: User, body: unknown) {
    yield* require_(user, "definitions/write", ref(user, "-"))
    const skill = yield* checkedSkill(user.tenant, body)
    const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
    const taken = new Conflict({ reason: "a skill with this id already exists" })
    if (written.some((d) => d.id === skill.id)) return yield* Effect.fail(taken)
    if (written.length >= MAX_TENANT_SKILLS) return yield* bad(`no more than ${MAX_TENANT_SKILLS} skills`)
    const version = skillVersion(skill)
    yield* keepVersion(user.tenant, user.id, version)
    const at = yield* nowIso
    const made: SkillDefinition = { tenant: user.tenant, id: skill.id, skill, createdBy: user.id, createdAt: at }
    if (!(yield* store((s: DefinitionStore) => s.insertSkillDefinition(made)))) return yield* Effect.fail(taken)
    yield* audit(user, `skill ${skill.id} created (${version.hash})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

/** Saves a skill again under its id: a new version, so admissions of jobs whose agent names it are stale at once. */
export const updateSkill = Effect.fn("api.updateSkill")(
  function*(user: User, id: string, body: unknown) {
    yield* require_(user, "definitions/write", ref(user, id))
    const skill = yield* checkedSkill(user.tenant, body)
    if (skill.id !== id) return yield* bad("the id cannot change: make a new skill instead")
    const saved = (yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))).find((d) => d.id === id)
    if (!saved) return yield* Effect.fail(new NotFound())
    const version = skillVersion(skill)
    if (skillVersion(saved.skill).hash === version.hash) return { ok: true }
    yield* requireNotOfPack(user.tenant, "skill", id)
    yield* keepVersion(user.tenant, user.id, version)
    const at = yield* nowIso
    if (
      !(yield* store((s: DefinitionStore) =>
        s.updateSkillDefinition({ ...saved, skill, updatedBy: user.id, updatedAt: at })
      ))
    ) {
      return yield* Effect.fail(new NotFound()) // deleted meanwhile
    }
    yield* audit(user, `skill ${id} changed (${version.hash})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

export const deleteSkill = Effect.fn("api.deleteSkill")(
  function*(user: User, id: string) {
    yield* require_(user, "definitions/write", ref(user, id))
    const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
    if (!written.some((d) => d.id === id)) {
      const inGit = yield* givenFromGit(user.tenant, id)
      return yield* Effect.fail(inGit ? new Conflict({ reason: "this skill is defined in git" }) : new NotFound())
    }
    yield* requireNotOfPack(user.tenant, "skill", id)
    // Unless a skill in git has taken the id over, an agent that names it would not be served without it.
    if (!(yield* givenFromGit(user.tenant, id))) {
      const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
      const registered = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
      const reader = readersOf(id, made, registered)[0]
      if (reader !== undefined) {
        return yield* Effect.fail(
          new Conflict({ reason: `${reader} reads this skill: take it out of the agent first` })
        )
      }
    }
    yield* store((s: DefinitionStore) => s.deleteSkillDefinition(user.tenant, id))
    yield* audit(user, `skill ${id} deleted`, yield* nowIso)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

// ---- Reading versions back ----

const KindSchema = Schema.Literals([
  "agent",
  "job",
  "integration",
  "release",
  "test",
  "data_source",
  "catalog_entry",
  "skill",
  "peer",
  "pack"
])

/** Whoever may read the thing may read its versions. */
const mayReadVersions = (user: User, kind: DefinitionKind) =>
  kind === "integration"
    ? require_(user, "integrations/read", { type: "Integration", id: "-", tenant: user.tenant })
    // A test holds what a run held, so it is read as runs are.
    : kind === "test"
    ? require_(user, "tests/read", ref(user, "-"))
    : require_(user, "definitions/read", ref(user, "-"))

export const listVersions = Effect.fn("api.listVersions")(function*(user: User, kind: string, name: string) {
  const known = yield* parse(KindSchema, kind)
  yield* mayReadVersions(user, known)
  const all = yield* store((s: VersionStore) => s.listVersions(user.tenant, known, name))
  return all.map(({ hash, createdBy, createdAt }): VersionInfo => ({ hash, createdBy, createdAt }))
})

export const getVersion = Effect.fn("api.getVersion")(function*(user: User, kind: string, hash: string) {
  const known = yield* parse(KindSchema, kind)
  yield* mayReadVersions(user, known)
  const found = yield* store((s: VersionStore) => s.getVersion(user.tenant, known, hash))
  if (!found) return yield* Effect.fail(new NotFound())
  // The store checks the hash: content someone changed underneath is not handed out as that version.
  const { tenant: _, ...version } = found
  return version
})
