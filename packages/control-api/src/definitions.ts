import { decodeSpec, specHash, specProblem } from "@agent-platform/arc-llm"
import { Slug } from "@agent-platform/arc-mcp"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "./authz"
import { nowIso } from "./clock"
import { BadRequest, Conflict, NotFound, Unavailable } from "./errors"
import { everyMs, JobSchema, JobTestSchema } from "./jobs"
import { allowed, JobsTag, keepVersion, parse, reconcileSchedules, require_, store, tenantJobs } from "./service"
import type { AgentDefinition, JobDefinition } from "./store"
import type { DefinitionKind, DefinitionsView, User, VersionInfo } from "./types"
import { agentVersion, intact, jobVersion } from "./versions"

// Agents and jobs a tenant administrator writes in the console, stored by the platform instead of git. Nothing reviews
// them on the way in, so what protects a run is the manager's admission: it covers the agent, the APIs it reads and the
// job itself. That is why creating is strict and deleting never leaves an admission behind.

const ref = (user: User, id: string): ResourceRef => ({ type: "Definition", id, tenant: user.tenant })

const DAY = 86_400_000

const audit = (user: User, what: string, ts: string) =>
  store((s) => s.appendAudit({ runId: "-", ts, step: "definition", outcome: `${user.tenant} ${what} by ${user.id}` }))

const bad = (reason: string) => Effect.fail(new BadRequest({ reason }))

/** Every tool the tenant's saved API integrations offer. */
const offeredTools = (tenant: string) =>
  Effect.map(store((s) => s.listIntegrations(tenant)), (all) => all.flatMap((i) => [...i.tools]))

export const listDefinitions = (user: User) => Effect.gen(function*() {
  yield* require_(user, "definitions/read", ref(user, "-"))
  const made = yield* store((s) => s.listAgentDefinitions(user.tenant))
  const registered = yield* store((s) => s.listAgents(user.tenant))
  const tools = yield* offeredTools(user.tenant)
  return {
    agents: made.map((d) => ({
      id: d.id,
      spec: d.spec,
      version: specHash(d.spec),
      createdBy: d.createdBy,
      createdAt: d.createdAt,
      // Has a worker picked up exactly this version?
      ready: registered.some((a) => a.id === d.id && a.specHash === specHash(d.spec))
    })),
    agentIds: [...new Set([...made.map((d) => d.id), ...registered.map((a) => a.id)])].sort(),
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      classification: t.classification,
      ...(t.method === "POST" ? { writes: true } : {})
    })),
    canCreate: yield* allowed(user, "definitions/write", ref(user, "-"))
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

export const createAgent = Effect.fn("api.createAgent")(function*(user: User, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, "-"))
  const spec = yield* Effect.mapError(decodeSpec(body), (e) => new BadRequest({ reason: e.reason }))
  const tools = yield* offeredTools(user.tenant)
  const problem = agentLimits(spec) ??
    specProblem(spec, (name) => tools.find((t) => t.name === name)?.parameters.map((p) => p.name))
  if (problem) return yield* bad(problem)
  // An id a worker already registered belongs to an agent in git: the console one would never be served.
  const registered = yield* store((s) => s.listAgents(user.tenant))
  const taken = new Conflict({ reason: "an agent with this id already exists" })
  const written = yield* store((s) => s.listAgentDefinitions(user.tenant))
  if (registered.some((a) => a.id === spec.id) || written.some((d) => d.id === spec.id)) {
    return yield* Effect.fail(taken)
  }
  yield* keepVersion(user.tenant, user.id, agentVersion(spec))
  const at = yield* nowIso
  const made: AgentDefinition = { tenant: user.tenant, id: spec.id, spec, createdBy: user.id, createdAt: at }
  if (!(yield* store((s) => s.insertAgentDefinition(made)))) return yield* Effect.fail(taken)
  // The hash ties this entry to the runs of the agent, which carry it.
  yield* audit(
    user,
    `agent ${spec.id} created (spec ${specHash(spec)}; tools ${spec.tools.join(",")}; model ${spec.model.id})`,
    at
  )
  return { ok: true }
})

export const deleteAgent = Effect.fn("api.deleteAgent")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const made = yield* store((s) => s.listAgentDefinitions(user.tenant))
  if (!made.some((d) => d.id === id)) return yield* Effect.fail(new NotFound())
  // Otherwise the agent could be written again under an admission that was given for this one.
  const job = (yield* tenantJobs(user.tenant)).find((j) => j.agentId === id)
  if (job) return yield* Effect.fail(new Conflict({ reason: `job ${job.id} uses this agent: delete that job first` }))
  yield* store((s) => s.deleteAgentDefinition(user.tenant, id))
  yield* store((s) => s.deleteAgent(user.tenant, id))
  yield* audit(user, `agent ${id} deleted`, yield* nowIso)
  return { ok: true }
})

const CreateJob = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agentId: Schema.String,
  input: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  manual: Schema.Boolean,
  // Intervals only. A cron line Temporal refuses would stop every other job's schedule from being set.
  schedule: Schema.optional(
    Schema.Struct({ every: Schema.String, overlap: Schema.Literals(["skip", "buffer_one", "allow_all"]) })
  ),
  test: Schema.optional(JobTestSchema)
})

const jobLimits = (j: typeof CreateJob.Type): string | undefined => {
  if (j.name.length > 100 || (j.description ?? "").length > 500) return "the name or description is too long"
  const fields = Object.entries(j.input)
  if (fields.length > 20) return "no more than 20 input fields"
  if (fields.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an input field is too long"
  const expected = Object.entries(j.test?.expect ?? {})
  if (expected.length > 20) return "no more than 20 expected fields"
  if (expected.some(([k, v]) => k.length > 60 || String(v).length > 2_000)) return "an expected field is too long"
  if (!j.manual && !j.schedule) return "choose how the job starts: by hand, on a schedule, or both"
  if (j.schedule) {
    const ms = everyMs(j.schedule.every)
    if (!(ms >= 60_000 && ms <= 365 * DAY)) return "repeat between every 1m and every 365d"
  }
  return undefined
}

export const createJob = Effect.fn("api.createJob")(function*(user: User, body: unknown) {
  yield* require_(user, "definitions/write", ref(user, "-"))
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
  const made = (yield* store((s) => s.listAgentDefinitions(user.tenant))).map((d) => d.id)
  const registered = (yield* store((s) => s.listAgents(user.tenant))).map((a) => a.id)
  if (![...made, ...registered].includes(job.agentId)) return yield* bad(`there is no agent ${job.agentId}`)
  const taken = new Conflict({ reason: "this job id is already taken" })
  // Schedules are named after the job alone, so an id is used once across git and every tenant.
  if ((yield* JobsTag).some((j) => j.id === job.id)) return yield* Effect.fail(taken)
  if ((yield* tenantJobs(user.tenant)).some((j) => j.id === job.id)) return yield* Effect.fail(taken)
  // An admission left by an earlier job of this id must not carry over to this one.
  yield* store((s) => s.deleteAdmission(user.tenant, job.id))
  const at = yield* nowIso
  yield* keepVersion(user.tenant, user.id, jobVersion(job))
  const saved: JobDefinition = { tenant: user.tenant, id: job.id, job, createdBy: user.id, createdAt: at }
  if (!(yield* store((s) => s.insertJobDefinition(saved)))) return yield* Effect.fail(taken)
  yield* audit(user, `job ${job.id} created (agent ${job.agentId})`, at)
  return { ok: true }
})

export const deleteJob = Effect.fn("api.deleteJob")(function*(user: User, id: string) {
  yield* require_(user, "definitions/write", ref(user, id))
  const made = yield* store((s) => s.listJobDefinitions(user.tenant))
  if (!made.some((d) => d.id === id)) {
    const inGit = (yield* JobsTag).some((j) => j.tenant === user.tenant && j.id === id)
    return yield* Effect.fail(inGit ? new Conflict({ reason: "this job is defined in git" }) : new NotFound())
  }
  yield* store((s) => s.deleteJobDefinition(user.tenant, id))
  yield* store((s) => s.deleteAdmission(user.tenant, id))
  yield* audit(user, `job ${id} deleted`, yield* nowIso)
  yield* reconcileSchedules
  return { ok: true }
})

/** For a worker: what each console agent of its tenant says. */
export const workerAgentDefinitions = (tenant: string) =>
  Effect.map(store((s) => s.listAgentDefinitions(tenant)), (all) => all.map((d) => d.spec))

// ---- Reading versions back ----

const KindSchema = Schema.Literals(["agent", "job", "integration", "release"])

/** Whoever may read the thing may read its versions. */
const mayReadVersions = (user: User, kind: DefinitionKind) =>
  kind === "integration"
    ? require_(user, "integrations/read", { type: "Integration", id: "-", tenant: user.tenant })
    : require_(user, "definitions/read", ref(user, "-"))

export const listVersions = (user: User, kind: string, name: string) =>
  Effect.gen(function*() {
    const known = yield* parse(KindSchema, kind)
    yield* mayReadVersions(user, known)
    const all = yield* store((s) => s.listVersions(user.tenant, known, name))
    return all.map(({ hash, createdBy, createdAt }): VersionInfo => ({ hash, createdBy, createdAt }))
  })

export const getVersion = (user: User, kind: string, hash: string) =>
  Effect.gen(function*() {
    const known = yield* parse(KindSchema, kind)
    yield* mayReadVersions(user, known)
    const found = yield* store((s) => s.getVersion(user.tenant, known, hash))
    if (!found) return yield* Effect.fail(new NotFound())
    // The hash is the promise: content someone changed underneath is not handed out as that version.
    if (!intact(found)) {
      return yield* Effect.fail(new Unavailable({ cause: `stored ${known} ${hash} does not match its hash` }))
    }
    const { tenant: _, ...version } = found
    return version
  })
