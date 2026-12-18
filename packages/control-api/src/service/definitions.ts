import { peerHost } from "@agent-platform/arc-a2a/peers"
import { type AgentSpec, decodeSpec, specHash, specProblem } from "@agent-platform/arc-llm"
import { Slug } from "@agent-platform/arc-mcp"
import type { JobId, TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { cronProblem } from "../domain/cron"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import { runId as makeRunId } from "../domain/ids"
import { everyMs, jobHash, JobSchema, JobTestSchema } from "../domain/jobs"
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
  allowed,
  ambiguousTools,
  ControllerTag,
  JobsTag,
  keepVersion,
  MAX_MESSAGE,
  parse,
  PeersTag,
  reconcileSchedules,
  require_,
  requireSkillsServed,
  ScopesTag,
  SkillsTag,
  store,
  tenantJobs,
  tenantSkills,
  tenantSources,
  usablePeers
} from "./index"

// Agents and jobs a tenant administrator writes in the console, stored by the platform instead of git. Nothing reviews
// them on the way in, so what protects a run is the manager's admission: it covers the agent, the APIs it reads and the
// job itself. That is why creating is strict and deleting never leaves an admission behind.

const ref = (user: User, id: string): ResourceRef => ({ type: "Definition", id, tenant: user.tenant })

const DAY = 86_400_000

const audit = (user: User, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendAudit({ runId: "-", ts, step: "definition", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

const bad = (reason: string) => Effect.fail(new BadRequest({ reason }))

/**
 * Every tool the tenant may give an agent: from its API integrations, data sources and granted catalog servers. A name
 * two sources offer is left out, and named in `ambiguous`: no worker would serve an agent that used it.
 */
const offeredTools = (tenant: TenantId) =>
  Effect.map(tenantSources(tenant), (all) => {
    const ambiguous = ambiguousTools(all)
    return {
      tools: all.flatMap((s) => s.tools.filter((t) => !ambiguous.has(t.name)).map((t) => ({ ...t, source: s }))),
      ambiguous
    }
  })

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
  const { tools } = yield* offeredTools(user.tenant)
  const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
  const usable = yield* tenantSkills(user.tenant)
  return {
    skills: usable.map(({ skill, origin }) => {
      const d = origin === "console" ? written.find((x) => x.id === skill.id) : undefined
      return {
        ...skill,
        origin,
        version: skillVersion(skill).hash,
        usedBy: readersOf(skill.id, made, registered),
        ...(d ? { createdBy: d.createdBy, ...(d.updatedBy ? { updatedBy: d.updatedBy } : {}) } : {})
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
      ready: registered.some((a) => a.id === d.id && a.specHash === specHash(d.spec))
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

/** Limits on what may be typed into a console, so one form cannot set up an unbounded or very costly agent. */
const agentLimits = (s: AgentDefinition["spec"]): string | undefined => {
  if (!Schema.is(Slug)(s.id)) return "the id must be lower case letters, digits and dashes"
  if (s.name.length > 100 || s.description.length > 500) return "the name or description is too long"
  if (s.instructions.length > 8_000) return "the instructions are longer than 8000 characters"
  if (s.riskTier !== "standard" && s.riskTier !== "low_trust") return "the risk tier is standard or low_trust"
  if (s.tools.length > 20) return "no more than 20 tools"
  if (Object.keys(s.output).length > 20) return "no more than 20 answer fields"
  if (s.limits.maxSteps > 25) return "no more than 25 steps"
  if ((s.limits.maxRepairs ?? 0) > 5) return "no more than 5 repairs"
  if (s.limits.approvalTimeoutMs > 7 * DAY) return "an approval cannot wait more than 7 days"
  if (!["ollama", "anthropic", "openai"].includes(s.model.provider ?? "")) {
    return "choose the model provider: ollama, anthropic or openai"
  }
  if (s.model.id.length > 100 || (s.model.maxTokens ?? 0) > 32_000) return "the model settings are out of range"
  return undefined
}

/**
 * What a team must be, checked whenever its lead or a member is saved: members made here, none with a team or a chat of
 * its own, and no restricted tool anywhere in a team that reads untrusted content, since what one member reads reaches
 * the others through the lead.
 */
const teamProblem = (
  lead: AgentSpec,
  specs: ReadonlyMap<string, AgentSpec>,
  restricted: ReadonlySet<string>
): string | undefined => {
  const members: AgentSpec[] = []
  for (const id of lead.team ?? []) {
    const member = specs.get(id)
    if (!member) return `${id} is not an agent made in the console, so it cannot be in a team made here`
    if (member.team) return `${id} leads a team, so it cannot be in one`
    if (member.conversation) return `${id} talks with a person, so it cannot be in a team`
    if (member.peers) return `${id} asks peers, so it cannot be in a team`
    members.push(member)
  }
  const all = [lead, ...members]
  // What a member reads reaches the lead, which writes the peer's task.
  if (lead.peers && all.some((a) => a.tools.some((t) => restricted.has(t)))) {
    return `${lead.id} asks peers: neither it nor its team may hold a restricted tool`
  }
  const low = all.find((a) => a.riskTier === "low_trust")
  // The lead too: what it reads, it can write into a member's task.
  const holder = all.find((a) => a.tools.some((t) => restricted.has(t)))
  return low && holder
    ? `${holder.id} holds a restricted tool and ${low.id} is low_trust: they cannot work in one team`
    : undefined
}

/** A spec as the form sent it: decoded, within limits, and using only tools one of the tenant's sources offers. */
const checkedSpec = (tenant: TenantId, body: unknown) =>
  Effect.gen(function*() {
    const spec = yield* Effect.mapError(decodeSpec(body), (e) => new BadRequest({ reason: e.reason }))
    const { tools, ambiguous } = yield* offeredTools(tenant)
    const twice = spec.tools.flatMap((t) => {
      const by = ambiguous.get(t)
      return by ? [`${t} is offered by both ${by.map((s) => `${s.kind} ${s.id}`).join(" and ")}`] : []
    })[0]
    const specs = new Map(
      (yield* store((s: DefinitionStore) => s.listAgentDefinitions(tenant))).map((d) => [d.id, d.spec])
    )
    specs.set(spec.id, spec)
    const restricted = new Set(tools.filter((t) => t.classification === "restricted").map((t) => t.name))
    // Its own team, and every team it is in: a change to a member must not break what a lead was saved with.
    const teams = [...specs.values()].filter((s) => s.team && (s.id === spec.id || s.team.includes(spec.id)))
    const known = new Set((yield* tenantSkills(tenant)).map((s) => s.skill.id))
    const unknown = spec.skills?.find((id) => !known.has(id))
    const reachable = new Set(usablePeers(tenant, yield* ScopesTag, yield* PeersTag).map((p) => p.id))
    const stranger = spec.peers?.find((id) => !reachable.has(id))
    // One without a team is not looked at by teamProblem.
    const restrictedHere = spec.peers && !spec.team && spec.tools.some((t) => restricted.has(t))
    const problem = agentLimits(spec) ?? twice ??
      (stranger === undefined ? undefined : `${stranger} is not one of this tenant's peers`) ??
      (restrictedHere ? "an agent that asks peers may hold no restricted tool" : undefined) ??
      (unknown === undefined ? undefined : `${unknown} is not one of this tenant's skills`) ??
      specProblem(spec, (name) => tools.find((t) => t.name === name)?.parameters) ??
      teams.map((t) => teamProblem(t, specs, restricted)).find((p) => p !== undefined)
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
})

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
})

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
  yield* store((s: AuditStore) =>
    s.appendAudit({ runId, ts: at, step: "trial.started", outcome: `${id} by ${user.id}` })
  )
  return { runId }
})

export const deleteAgent = Effect.fn("api.deleteAgent")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
  if (!made.some((d) => d.id === id)) return yield* Effect.fail(new NotFound())
  const lead = made.find((d) => d.spec.team?.includes(id))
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
})

const Overlap = Schema.Literals(["skip", "buffer_one", "allow_all"])
const CreateJob = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agentId: Schema.String,
  input: InputSchema,
  manual: Schema.Boolean,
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

const knownTimezone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz })
    return true
  } catch {
    return false
  }
}
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,59}$/

const jobLimits = (j: typeof CreateJob.Type): string | undefined => {
  if (j.name.length > 100 || (j.description ?? "").length > 500) return "the name or description is too long"
  const fields = Object.entries(j.input)
  if (fields.length > 20) return "no more than 20 input fields"
  if (fields.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an input field is too long"
  const expected = Object.entries(j.test?.expect ?? {})
  if (expected.length > 20) return "no more than 20 expected fields"
  if (expected.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an expected field is too long"
  if (!j.manual && !j.schedule && !j.push && !j.a2a) {
    return "choose how the job starts: by hand, on a schedule, by a webhook, by another agent"
  }
  if (j.a2a) {
    const fields = Object.keys(j.a2a.input)
    if (j.a2a.clients.length === 0 || j.a2a.clients.length > 10) return "name from 1 to 10 clients"
    if (fields.length > 20) return "no more than 20 fields from a call"
    if (fields.some((f) => !FIELD_NAME.test(f))) return "a field of a call is a name of letters, digits and _"
    if (fields.some((f) => f in j.input)) return "a field of a call has the name of an input"
    if (!Number.isInteger(j.a2a.ratePerMinute) || j.a2a.ratePerMinute < 1 || j.a2a.ratePerMinute > 600) {
      return "a job takes from 1 to 600 calls a minute"
    }
    if (!Number.isInteger(j.a2a.maxConcurrent) || j.a2a.maxConcurrent < 1 || j.a2a.maxConcurrent > 50) {
      return "a job has from 1 to 50 called runs going at once"
    }
  }
  const s = j.schedule
  if (s && (s.every === undefined) === (s.cron === undefined)) {
    return "repeat by an interval or by a cron line, not both"
  }
  if (s?.every !== undefined) {
    if (s.timezone !== undefined) return "an interval has no timezone"
    const ms = everyMs(s.every)
    if (!(ms >= 60_000 && ms <= 365 * DAY)) return "repeat between every 1m and every 365d"
  }
  if (s?.cron !== undefined) {
    const problem = cronProblem(s.cron)
    if (problem) return problem
    if (s.timezone === undefined) return "a cron line needs a timezone"
    if (!knownTimezone(s.timezone)) return `there is no timezone ${s.timezone}`
  }
  if (j.push) {
    const fields = Object.keys(j.push.input)
    if (j.push.eventType.length === 0 || j.push.eventType.length > 200) return "give the event type the hook takes"
    if (fields.length > 20) return "no more than 20 fields from an event"
    if (fields.some((f) => !FIELD_NAME.test(f))) return "an event field is a name of letters, digits and _"
    if (fields.some((f) => f in j.input)) return "an event field has the name of an input"
    if (!Number.isInteger(j.push.ratePerMinute) || j.push.ratePerMinute < 1 || j.push.ratePerMinute > 600) {
      return "a webhook takes from 1 to 600 events a minute"
    }
    if (!Number.isInteger(j.push.maxConcurrent) || j.push.maxConcurrent < 1 || j.push.maxConcurrent > 50) {
      return "a webhook has from 1 to 50 runs going at once"
    }
  }
  return undefined
}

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
    const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
    const registered = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
    if (![...made.map((d) => d.id), ...registered.map((a) => a.id)].includes(job.agentId)) {
      return yield* bad(`there is no agent ${job.agentId}`)
    }
    const talks = made.find((d) => d.id === job.agentId)?.spec.conversation === true ||
      registered.find((a) => a.id === job.agentId)?.conversation === true
    const callers = (yield* ScopesTag).tenants[user.tenant]?.a2aClients ?? {}
    const stranger = job.a2a?.clients.find((c) => !(c in callers))
    if (stranger !== undefined) return yield* bad(`${stranger} is not one of this tenant's A2A clients`)
    if (talks && (job.schedule || job.push || job.a2a)) {
      return yield* bad("an agent that talks with a person is started by hand only")
    }
    // A hook's secret is one the tenant may use for hooks (scopes.json): a tenant admin must not pick just any.
    const hookSecrets = (yield* ScopesTag).tenants[user.tenant]?.hookSecrets ?? []
    if (job.push && !hookSecrets.includes(job.push.secret)) {
      return yield* bad(`${job.push.secret} is not a secret this tenant's webhooks may use`)
    }
    return job
  })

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
})

/**
 * Saves a job again under its id: a new version, and another release, so its admission is stale and its schedule
 * removed until a manager admits it again.
 */
export const updateJob = Effect.fn("api.updateJob")(function*(user: User, id: JobId, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, id))
  const job = yield* checkedJob(user, body)
  if (job.id !== id) return yield* bad("the id cannot change: make a new job instead")
  const saved = (yield* store((s: DefinitionStore) => s.listJobDefinitions(user.tenant))).find((d) => d.id === id)
  if (!saved) {
    const inGit = (yield* JobsTag).some((j) => j.tenant === user.tenant && j.id === id)
    return yield* Effect.fail(inGit ? new Conflict({ reason: "this job is defined in git" }) : new NotFound())
  }
  if (jobHash(saved.job) === jobHash(job)) return { ok: true }
  yield* keepVersion(user.tenant, user.id, jobVersion(job))
  const at = yield* nowIso
  if (
    !(yield* store((s: DefinitionStore) => s.updateJobDefinition({ ...saved, job, updatedBy: user.id, updatedAt: at })))
  ) {
    return yield* Effect.fail(new NotFound())
  }
  yield* audit(user, `job ${id} changed (agent ${job.agentId})`, at)
  yield* reconcileSchedules
  return { ok: true }
})

export const deleteJob = Effect.fn("api.deleteJob")(function*(user: User, id: JobId) {
  yield* require_(user, "definitions/write", ref(user, id))
  const made = yield* store((s: DefinitionStore) => s.listJobDefinitions(user.tenant))
  if (!made.some((d) => d.id === id)) {
    const inGit = (yield* JobsTag).some((j) => j.tenant === user.tenant && j.id === id)
    return yield* Effect.fail(inGit ? new Conflict({ reason: "this job is defined in git" }) : new NotFound())
  }
  yield* store((s: DefinitionStore) => s.deleteJobDefinition(user.tenant, id))
  yield* store((s: DefinitionStore) => s.deleteAdmission(user.tenant, id))
  yield* audit(user, `job ${id} deleted`, yield* nowIso)
  yield* reconcileSchedules
  return { ok: true }
})

/** For a worker: what each console agent of its tenant says. */
export const workerAgentDefinitions = Effect.fn("api.workerAgentDefinitions")((tenant: TenantId) =>
  Effect.map(store((s: DefinitionStore) => s.listAgentDefinitions(tenant)), (all) => all.map((d) => d.spec))
)

// ---- Skills ----

// A skill's text is followed as instructions by every agent that names it. It grants no tool and changes no policy, and
// as for agents, the manager's admission is the review: saving one again is another release of those jobs.

const MAX_SKILLS = 50
const MAX_SKILL_BYTES = 16 * 1024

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
    const problem = !Schema.is(Slug)(skill.id)
      ? "the id must be lower case letters, digits and dashes"
      : skill.description === "" || skill.text === ""
      ? "a skill has a description and a text"
      : skill.description.length > 500 || /[\r\n]/.test(skill.description)
      ? "the description is one line of at most 500 characters"
      : Buffer.byteLength(skill.text) > MAX_SKILL_BYTES
      ? "the text is larger than 16 KB"
      : undefined
    if (problem) return yield* bad(problem)
    if (inGit) return yield* Effect.fail(new Conflict({ reason: "a skill in git has this id" }))
    return skill
  })

export const createSkill = Effect.fn("api.createSkill")(function*(user: User, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, "-"))
  const skill = yield* checkedSkill(user.tenant, body)
  const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
  const taken = new Conflict({ reason: "a skill with this id already exists" })
  if (written.some((d) => d.id === skill.id)) return yield* Effect.fail(taken)
  if (written.length >= MAX_SKILLS) return yield* bad(`no more than ${MAX_SKILLS} skills`)
  const version = skillVersion(skill)
  yield* keepVersion(user.tenant, user.id, version)
  const at = yield* nowIso
  const made: SkillDefinition = { tenant: user.tenant, id: skill.id, skill, createdBy: user.id, createdAt: at }
  if (!(yield* store((s: DefinitionStore) => s.insertSkillDefinition(made)))) return yield* Effect.fail(taken)
  yield* audit(user, `skill ${skill.id} created (${version.hash})`, at)
  yield* reconcileSchedules
  return { ok: true }
})

/** Saves a skill again under its id: a new version, so admissions of jobs whose agent names it are stale at once. */
export const updateSkill = Effect.fn("api.updateSkill")(function*(user: User, id: string, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, id))
  const skill = yield* checkedSkill(user.tenant, body)
  if (skill.id !== id) return yield* bad("the id cannot change: make a new skill instead")
  const saved = (yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))).find((d) => d.id === id)
  if (!saved) return yield* Effect.fail(new NotFound())
  const version = skillVersion(skill)
  if (skillVersion(saved.skill).hash === version.hash) return { ok: true }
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
  yield* reconcileSchedules
  return { ok: true }
})

export const deleteSkill = Effect.fn("api.deleteSkill")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const written = yield* store((s: DefinitionStore) => s.listSkillDefinitions(user.tenant))
  if (!written.some((d) => d.id === id)) {
    const inGit = yield* givenFromGit(user.tenant, id)
    return yield* Effect.fail(inGit ? new Conflict({ reason: "this skill is defined in git" }) : new NotFound())
  }
  // Unless a skill in git has taken the id over, an agent that names it would not be served without it.
  if (!(yield* givenFromGit(user.tenant, id))) {
    const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
    const registered = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
    const reader = readersOf(id, made, registered)[0]
    if (reader !== undefined) {
      return yield* Effect.fail(new Conflict({ reason: `${reader} reads this skill: take it out of the agent first` }))
    }
  }
  yield* store((s: DefinitionStore) => s.deleteSkillDefinition(user.tenant, id))
  yield* audit(user, `skill ${id} deleted`, yield* nowIso)
  yield* reconcileSchedules
  return { ok: true }
})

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
  "peer"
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
