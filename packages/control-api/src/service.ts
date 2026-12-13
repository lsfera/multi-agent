import { Cedar } from "@agent-platform/cedar"
import { AgentRegistrationSchema, ApprovalSchema, AuditEntrySchema, RunSchema } from "@agent-platform/contracts"
import { Context, Effect, Layer, Schedule, Schema } from "effect"
import { randomUUID } from "node:crypto"
import type { Authenticator } from "./auth"
import { type ConsoleAction, isAllowed, type ResourceRef } from "./authz"
import { nowIso } from "./clock"
import type { RunController, ScheduledJob } from "./controller"
import { BadRequest, Conflict, Forbidden, NotFound, Unavailable } from "./errors"
import { AdmitBodySchema, canonical, type Job, jobHash } from "./jobs"
import { toAgent } from "./reporter"
import type { Store } from "./store"
import type {
  AdmissionStatus,
  Agent,
  Approval,
  AuditEntry,
  JobAdmission,
  JobGrants,
  JobView,
  Run,
  TenantSettings,
  User
} from "./types"

// Services are tags; programs below are pure descriptions. The HTTP edge (app.ts) runs them.
export class StoreTag extends Context.Service<StoreTag, Store>()("api/Store") {}
export class AuthTag extends Context.Service<AuthTag, Authenticator>()("api/Auth") {}
export class ControllerTag extends Context.Service<ControllerTag, RunController>()("api/Controller") {}
export class JobsTag extends Context.Service<JobsTag, readonly Job[]>()("api/Jobs") {}
export type ApiServices = StoreTag | AuthTag | ControllerTag | JobsTag | Cedar

export const apiLayer = <E>(
  d: {
    store: Store
    auth: Authenticator
    controller: RunController
    jobs?: readonly Job[]
    cedar: Layer.Layer<Cedar, E>
  }
) =>
  Layer.mergeAll(
    Layer.succeed(StoreTag, d.store),
    Layer.succeed(AuthTag, d.auth),
    Layer.succeed(ControllerTag, d.controller),
    Layer.succeed(JobsTag, d.jobs ?? []),
    d.cedar
  )

/** Runs a store call; the port is Effect-native, so failures are already typed as Unavailable. */
const store = <A>(f: (s: Store) => Effect.Effect<A, Unavailable>) => Effect.flatMap(StoreTag, f)

export const authenticate = (header: string | undefined) => Effect.flatMap(AuthTag, (a) => a.authenticate(header))

/** Cedar check. A Cedar error is a denial (fail closed), never a pass. */
const allowed = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  isAllowed(user, action, resource, ctx).pipe(
    // Fail closed, but never silently: a broken policy must be visible, not look like "everyone is forbidden".
    Effect.tapError((e) =>
      Effect.logWarning("cedar evaluation failed, denying").pipe(
        Effect.annotateLogs({ action, userId: user.id, tenant: resource.tenant, cause: String(e) })
      )
    ),
    Effect.orElseSucceed(() => false)
  )
const require_ = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  Effect.filterOrFail(allowed(user, action, resource, ctx), (ok) => ok, () => new Forbidden())

const runRef = (r: Run): ResourceRef => ({ type: "Run", id: r.id, tenant: r.tenant })
const approvalRef = (a: Approval): ResourceRef => ({
  type: "Approval",
  id: a.id,
  tenant: a.tenant,
  requester: a.requester,
  amount: a.amount
})
const settingsRef = (u: User): ResourceRef => ({ type: "Settings", id: u.tenant, tenant: u.tenant })

/** A run in another tenant looks like a run that does not exist. */
const ownRun = (user: User, id: string) =>
  Effect.flatMap(
    store((s) => s.getRun(id)),
    (run) => run && run.tenant === user.tenant ? Effect.succeed(run) : Effect.fail(new NotFound())
  )

const filterAllowed = <T>(items: T[], check: (t: T) => Effect.Effect<boolean, never, Cedar>) =>
  Effect.filter(items, check, { concurrency: 1 })

export const me = (user: User) =>
  Effect.map(store((s) => s.getSettings(user.tenant)), (settings) => ({ user, settings }))

export const listRuns = (user: User) =>
  Effect.flatMap(
    store((s) => s.listRuns(user.tenant)),
    (runs) => filterAllowed(runs, (r) => allowed(user, "runs/read", runRef(r)))
  )

export const getRun = (user: User, id: string) => Effect.gen(function*() {
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/read", runRef(run))
  return { run, audit: yield* store((s) => s.listAudit(run.id)) }
})

export const killRun = Effect.fn("api.killRun")(function*(user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/kill", runRef(run))
  const controller = yield* ControllerTag
  yield* controller.kill(run.id)
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: `requested by ${user.id}` }
  yield* store((s) => s.appendAudit(entry))
  return { ok: true }
})

// ---- Jobs (catalog): definitions in git, admitted by a manager with role assignments, then started by a human or a schedule ----

const NO_GRANTS: JobGrants = { view: [], edit: [], run: [] }

/** Is the manager's admission still about what is deployed now? Any change to the definition (or the agent's spec) makes it stale. */
export const admissionStatus = (
  job: Job,
  admission: JobAdmission | undefined,
  agent: Agent | undefined
): AdmissionStatus => {
  if (!admission) return "not_admitted"
  if (admission.definitionHash !== jobHash(job)) return "stale"
  if (admission.agentSpecHash && agent?.specHash && admission.agentSpecHash !== agent.specHash) return "stale"
  return "admitted"
}

/** Everything Cedar and the console need to know about one job. */
const jobContext = (job: Job, admissions: readonly JobAdmission[], agents: readonly Agent[]) => {
  const admission = admissions.find((a) => a.jobId === job.id && a.tenant === job.tenant)
  const status = admissionStatus(job, admission, agents.find((a) => a.id === job.agentId))
  const grants = status === "admitted" ? admission!.grants : NO_GRANTS
  const ref: ResourceRef = {
    type: "Job",
    id: job.id,
    tenant: job.tenant,
    job: { admitted: status === "admitted", ...grants }
  }
  return { admission, status, grants, ref }
}

const tenantJobContexts = (user: User) => Effect.gen(function*() {
  const mine = (yield* JobsTag).filter((j) => j.tenant === user.tenant)
  const admissions = yield* store((s) => s.listAdmissions(user.tenant))
  const agents = yield* store((s) => s.listAgents(user.tenant))
  return mine.map((job) => ({ job, ...jobContext(job, admissions, agents) }))
})

const ownJob = (user: User, id: string) => Effect.gen(function*() {
  const found = (yield* tenantJobContexts(user)).find((c) => c.job.id === id) // another tenant's job looks like one that does not exist
  return found ?? (yield* Effect.fail(new NotFound()))
})

export const listJobs = (user: User) => Effect.gen(function*() {
  const visible = yield* filterAllowed(yield* tenantJobContexts(user), (c) => allowed(user, "jobs/read", c.ref))
  const controller = yield* ControllerTag
  const states = yield* controller.scheduleStates(
    visible.filter((c) => c.job.schedule && c.status === "admitted").map((c) => c.job.id)
  )
  const agents = yield* store((s) => s.listAgents(user.tenant))
  return visible.map(({ job: j, status, admission }): JobView => ({
    id: j.id,
    name: j.name,
    description: j.description,
    agentId: j.agentId,
    manual: j.manual,
    admission: {
      status,
      grants: admission?.grants,
      approvedBy: admission?.approvedBy,
      approvedAt: admission?.approvedAt,
      waivedTools: admission?.waivedTools
    },
    writeTools: (agents.find((a) => a.id === j.agentId)?.tools ?? []).filter((t) => t.sideEffect === "write").map((t) =>
      t.name
    ),
    push: j.push &&
      { eventType: j.push.eventType, ratePerMinute: j.push.ratePerMinute, maxConcurrent: j.push.maxConcurrent },
    schedule: j.schedule &&
      {
        cron: j.schedule.cron,
        every: j.schedule.every,
        timezone: j.schedule.timezone,
        overlap: j.schedule.overlap,
        ...states[j.id]
      }
  }))
})

/** Jobs whose admission is current, across tenants: exactly the ones allowed to have a schedule. */
const activeJobs = Effect.gen(function*() {
  const jobs = yield* JobsTag
  const out: ScheduledJob[] = []
  for (const tenant of new Set(jobs.map((j) => j.tenant))) {
    const admissions = yield* store((s) => s.listAdmissions(tenant))
    const agents = yield* store((s) => s.listAgents(tenant))
    for (const j of jobs.filter((x) => x.tenant === tenant)) {
      const c = jobContext(j, admissions, agents)
      if (c.status === "admitted") out.push({ job: j, approvalWaivers: c.admission!.waivedTools })
    }
  }
  return out
})

/** Makes Temporal's schedules match what is admitted (called at startup and after every admit or revoke). */
export const reconcileSchedules = Effect.gen(function*() {
  const controller = yield* ControllerTag
  yield* controller.syncSchedules(yield* activeJobs)
})

/**
 * Manual trigger. Authorized by the manager's run grant, not by a per-run approval. The human becomes the requester,
 * so separation of duties still keeps them from approving their own writes inside the run.
 */
export const runJob = Effect.fn("api.runJob")(function*(user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/run", ref)
  if (!job.manual) return yield* Effect.fail(new Conflict({ reason: "this job is not started by hand" }))
  const agents = yield* store((s) => s.listAgents(user.tenant))
  if (!agents.some((a) => a.id === job.agentId)) {
    return yield* Effect.fail(new Conflict({ reason: "agent is not registered" }))
  }
  const runId = `run-${job.id}-${yield* Effect.sync(() => randomUUID())}`
  const controller = yield* ControllerTag
  yield* controller.start(runId, { agentId: job.agentId, tenant: job.tenant, requester: user.id, input: job.input })
  const startedAt = yield* nowIso
  yield* store((s) => s.appendAudit({ runId, ts: startedAt, step: "job.started", outcome: `${job.id} by ${user.id}` }))
  return { runId }
})

const PauseBody = Schema.Struct({ paused: Schema.Boolean })
export const setJobPaused = Effect.fn("api.setJobPaused")(function*(user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/pause", ref)
  if (!job.schedule) return yield* Effect.fail(new Conflict({ reason: "this job has no schedule" }))
  const { paused } = yield* parse(PauseBody, body)
  const controller = yield* ControllerTag
  yield* controller.setSchedulePaused(job.id, paused, `${paused ? "paused" : "resumed"} by ${user.id}`)
  const at = yield* nowIso
  yield* store((s) =>
    s.appendAudit({
      runId: "-",
      ts: at,
      step: "job.schedule",
      outcome: `${job.id} ${paused ? "paused" : "resumed"} by ${user.id}`
    })
  )
  return { ok: true, paused }
})

/** A manager admits (or re-admits after a change) a job to the catalog and assigns who may view, edit and run it. */
export const admitJob = Effect.fn("api.admitJob")(function*(user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/admit", ref)
  const { waiveApproval = [], ...grants } = yield* parse(AdmitBodySchema, body)
  const agent = (yield* store((s) => s.listAgents(user.tenant))).find((a) => a.id === job.agentId)
  const waived = [...new Set(waiveApproval)]
  if (waived.length > 0) {
    yield* require_(user, "jobs/waive", ref) // a narrower power than admitting
    const writeTools = new Set((agent?.tools ?? []).filter((t) => t.sideEffect === "write").map((t) => t.name))
    if (!agent) {
      return yield* Effect.fail(new BadRequest({ reason: "agent is not registered, so approvals cannot be waived" }))
    }
    const bad = waived.filter((t) => !writeTools.has(t))
    if (bad.length > 0) {
      return yield* Effect.fail(new BadRequest({ reason: `not a write tool of this agent: ${bad.join(", ")}` }))
    }
  }
  const approvedAt = yield* nowIso
  const admission: JobAdmission = {
    tenant: job.tenant,
    jobId: job.id,
    definitionHash: jobHash(job),
    agentSpecHash: agent?.specHash,
    grants: { view: [...grants.view], edit: [...grants.edit], run: [...grants.run] },
    waivedTools: waived,
    approvedBy: user.id,
    approvedAt
  }
  yield* store((s) => s.putAdmission(admission))
  yield* store((s) =>
    s.appendAudit({
      runId: "-",
      ts: approvedAt,
      step: "job.admitted",
      outcome: `${job.id} by ${user.id}; view ${grants.view.join(",") || "-"}; edit ${
        grants.edit.join(",") || "-"
      }; run ${grants.run.join(",") || "-"}; approval waived for scheduled runs: ${waived.join(",") || "-"}`
    })
  )
  yield* reconcileSchedules
  return { ok: true }
})

export const revokeJob = Effect.fn("api.revokeJob")(function*(user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/admit", ref)
  yield* store((s) => s.deleteAdmission(job.tenant, job.id))
  const at = yield* nowIso
  yield* store((s) => s.appendAudit({ runId: "-", ts: at, step: "job.revoked", outcome: `${job.id} by ${user.id}` }))
  yield* reconcileSchedules
  return { ok: true }
})

export const listApprovals = (user: User, status?: Approval["status"]) =>
  Effect.flatMap(
    store((s) => s.listApprovals(user.tenant, status)),
    (list) => filterAllowed(list, (a) => allowed(user, "approvals/read", approvalRef(a)))
  )

const DecisionBody = Schema.Struct({ approved: Schema.Boolean, reason: Schema.optional(Schema.String) })
const SettingsBody = Schema.Struct({ separationOfDuties: Schema.Boolean })
const parse = <S extends Schema.Decoder<unknown>>(
  schema: S,
  body: unknown
): Effect.Effect<S["Type"], BadRequest, S["DecodingServices"]> =>
  Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(() => new BadRequest({ reason: "invalid body" })))

export const decideApproval = Effect.fn("api.decideApproval")(function*(user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const approval = yield* store((s) => s.getApproval(id))
  if (!approval || approval.tenant !== user.tenant) return yield* Effect.fail(new NotFound())
  if (approval.status !== "pending") return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  const settings = yield* store((s) => s.getSettings(user.tenant))
  yield* require_(user, "approvals/decide", approvalRef(approval), {
    separation_of_duties: settings.separationOfDuties
  })
  const { approved, reason } = yield* parse(DecisionBody, body)
  const decided: Approval = {
    ...approval,
    status: approved ? "approved" : "rejected",
    decidedBy: user.id,
    decidedAt: yield* nowIso,
    reason
  }
  // Two approvers racing: only the first compare-and-set wins; the other gets a conflict.
  const won = yield* store((s) => s.decideApproval(decided))
  if (!won) return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  yield* store((s) =>
    s.appendAudit({
      runId: approval.runId,
      ts: decided.decidedAt!,
      step: "approval.decided",
      outcome: `${decided.status} by ${user.id}`
    })
  )
  const controller = yield* ControllerTag
  // The decision is recorded; delivery to the run is retried so a brief outage does not strand it.
  // A signal is idempotent for the workflow (first decision wins), so a repeat is safe.
  yield* controller.deliverApproval(approval.runId, { approvalId: approval.id, approved, approver: user.id }).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("100 millis") })
  )
  return decided
})

export const listAgents = (user: User) => Effect.gen(function*() {
  yield* require_(user, "agents/read", settingsRef(user))
  return yield* store((s) => s.listAgents(user.tenant))
})

export const getSettings = (user: User) => Effect.gen(function*() {
  yield* require_(user, "settings/read", settingsRef(user))
  return yield* store((s) => s.getSettings(user.tenant))
})

export const putSettings = (user: User, body: unknown) => Effect.gen(function*() {
  yield* require_(user, "settings/write", settingsRef(user))
  const { separationOfDuties } = yield* parse(SettingsBody, body)
  const next: TenantSettings = { tenant: user.tenant, separationOfDuties }
  yield* store((s) => s.putSettings(next))
  const ts = yield* nowIso
  yield* store((s) =>
    s.appendAudit({
      runId: "-",
      ts,
      step: "settings.updated",
      outcome: `separationOfDuties=${separationOfDuties} by ${user.id}`
    })
  )
  return next
})

// Internal ingest (platform services reporting in). Bodies are decoded with the shared contracts, not cast.
export const ingestRun = (body: unknown) =>
  Effect.flatMap(parse(RunSchema, body), (run) => store((s) => s.upsertRun(run)))
export const ingestAudit = (body: unknown) =>
  Effect.flatMap(parse(AuditEntrySchema, body), (e) => store((s) => s.appendAudit(e)))
export const ingestApproval = (body: unknown) =>
  Effect.flatMap(parse(ApprovalSchema, body), (a) => Effect.asVoid(store((s) => s.insertApprovalIfAbsent(a)))) // retries must not reopen a decided approval

/** A worker announces its agent. Written and audited only when something changed, since workers repeat it. */
export const ingestAgent = (body: unknown) =>
  Effect.gen(function*() {
    const agent = toAgent(yield* parse(AgentRegistrationSchema, body))
    const known = (yield* store((s) => s.listAgents(agent.tenant))).find((a) => a.id === agent.id)
    if (known && canonical(known) === canonical(agent)) return
    yield* store((s) => s.upsertAgent(agent))
    const ts = yield* nowIso
    yield* store((s) =>
      s.appendAudit({ runId: "-", ts, step: "agent.registered", outcome: `${agent.id} for ${agent.tenant}` })
    )
  })
