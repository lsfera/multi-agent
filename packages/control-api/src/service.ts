import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import { canonicalHash, captureContent, runTrace } from "@agent-platform/arc-runtime"
import { Cedar } from "@agent-platform/cedar"
import {
  AgentRegistrationSchema,
  ApprovalSchema,
  AuditEntrySchema,
  RunEventSchema,
  RunSchema
} from "@agent-platform/contracts"
import { Context, Effect, Layer, Ref, Schedule, Schema, Semaphore } from "effect"
import { createHash, randomUUID } from "node:crypto"
import type { Authenticator } from "./auth"
import { type ConsoleAction, isAllowed, type ResourceRef } from "./authz"
import { nowIso } from "./clock"
import type { RunController, ScheduledJob } from "./controller"
import { BadRequest, Conflict, Forbidden, NotFound, Unavailable } from "./errors"
import { AdmitBodySchema, canonical, type Job, jobHash } from "./jobs"
import { noPlugins, type PluginCatalog } from "./plugins"
import { toAgent } from "./reporter"
import { dbSlot, isDbSlot, isLlmSlot, levelsFor, noScopes, resolve, type Scopes, SlotSchema } from "./scopes"
import type { Store } from "./store"
import type {
  AdmissionStatus,
  Agent,
  ApiIntegration,
  Approval,
  AuditEntry,
  Binding,
  ConfigView,
  Grant,
  JobAdmission,
  JobGrants,
  JobView,
  PluginView,
  Run,
  RunDetail,
  RunEvent,
  ScopeView,
  TenantSettings,
  User
} from "./types"
import { agentVersion, integrationVersion, jobVersion, type Release, releaseVersion, type Version } from "./versions"

/** As long as anything a person types in a chat. */
const MAX_MESSAGE = 4000

// Services are tags; programs below are pure descriptions. The HTTP edge (app.ts) runs them.
export class StoreTag extends Context.Service<StoreTag, Store>()("api/Store") {}
export class AuthTag extends Context.Service<AuthTag, Authenticator>()("api/Auth") {}
export class ControllerTag extends Context.Service<ControllerTag, RunController>()("api/Controller") {}
export class JobsTag extends Context.Service<JobsTag, readonly Job[]>()("api/Jobs") {}
export class ScopesTag extends Context.Service<ScopesTag, Scopes>()("api/Scopes") {}
export class PluginsTag extends Context.Service<PluginsTag, PluginCatalog>()("api/Plugins") {}
/**
 * One schedule reconcile at a time, so the last to run has read the latest state. `owed` stays set while schedules may
 * not match what is admitted. Per process [Unverified for several API instances].
 */
export class SchedulesTag extends Context.Service<SchedulesTag, {
  readonly lock: Semaphore.Semaphore
  readonly owed: Ref.Ref<boolean>
}>()("api/Schedules") {}
export type ApiServices = StoreTag | AuthTag | ControllerTag | JobsTag | ScopesTag | PluginsTag | SchedulesTag | Cedar

export const apiLayer = <E>(
  d: {
    store: Store
    auth: Authenticator
    controller: RunController
    jobs?: readonly Job[]
    scopes?: Scopes
    plugins?: PluginCatalog
    cedar: Layer.Layer<Cedar, E>
  }
) =>
  Layer.mergeAll(
    Layer.succeed(StoreTag, d.store),
    Layer.succeed(AuthTag, d.auth),
    Layer.succeed(ControllerTag, d.controller),
    Layer.succeed(JobsTag, d.jobs ?? []),
    Layer.succeed(ScopesTag, d.scopes ?? noScopes),
    Layer.succeed(PluginsTag, d.plugins ?? noPlugins),
    Layer.effect(SchedulesTag, Effect.all({ lock: Semaphore.make(1), owed: Ref.make(false) })),
    d.cedar
  )

/** Runs a store call; the port is Effect-native, so failures are already typed as Unavailable. */
export const store = <A>(f: (s: Store) => Effect.Effect<A, Unavailable>) => Effect.flatMap(StoreTag, f)

export const authenticate = (header: string | undefined) =>
  Effect.flatMap(AuthTag, (a) => a.authenticate(header)).pipe(
    Effect.tap((u) => Effect.annotateCurrentSpan({ userId: u.id, tenant: u.tenant }))
  )

/** Cedar check. A Cedar error is a denial (fail closed), never a pass. */
export const allowed = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  isAllowed(user, action, resource, ctx).pipe(
    // Fail closed, but never silently: a broken policy must be visible, not look like "everyone is forbidden".
    Effect.tapError((e) =>
      Effect.logWarning("cedar evaluation failed, denying").pipe(
        Effect.annotateLogs({ action, userId: user.id, tenant: resource.tenant, cause: String(e) })
      )
    ),
    Effect.orElseSucceed(() => false)
  )
/** An enforcement decision, so it is logged: every refusal, and every allowed action that is not a read. */
export const require_ = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  allowed(user, action, resource, ctx).pipe(
    Effect.tap((ok) => {
      const log = ok && action.endsWith("/read") ? Effect.logDebug("authorization") : Effect.logInfo("authorization")
      return log.pipe(Effect.annotateLogs({
        userId: user.id,
        tenant: user.tenant,
        action,
        resource: `${resource.type}::${resource.id}`,
        decision: ok ? "allow" : "deny"
      }))
    }),
    Effect.filterOrFail((ok) => ok, () => new Forbidden())
  )

/** Keeps a version. Do this before anything points at it, so no reference is ever to content that was not kept. */
export const keepVersion = (tenant: string, by: string, v: Version) =>
  Effect.flatMap(nowIso, (createdAt) => store((s) => s.insertVersion({ ...v, tenant, createdBy: by, createdAt })))

const runRef = (r: Run): ResourceRef => ({ type: "Run", id: r.id, tenant: r.tenant, requester: r.requester })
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

/**
 * The step of the question a conversation is waiting on: the last thing said, when the agent said it. A question already
 * answered is not waiting, even before the run says it has moved on.
 */
const questionOf = (run: Run, events: readonly RunEvent[]) => {
  if (run.status !== "waiting_input") return undefined
  const last = events.filter((e): e is Extract<RunEvent, { kind: "message" }> => e.kind === "message").at(-1)
  return last?.from === "agent" ? last.step : undefined
}

export const getRun = (user: User, id: string, traceUi?: string) => Effect.gen(function*() {
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/read", runRef(run))
  // Independent reads and checks, made together.
  const { events, settings, asked, audit, canKill, canReply } = yield* Effect.all(
    {
      events: store((s) => s.listRunEvents(run.id)),
      settings: store((s) => s.getSettings(user.tenant)),
      asked: store((s) => s.listRunApprovals(run.id)),
      audit: store((s) => s.listAudit(run.id)),
      canKill: allowed(user, "runs/kill", runRef(run)),
      canReply: allowed(user, "runs/reply", runRef(run))
    },
    { concurrency: "unbounded" }
  )
  const approvals = yield* Effect.forEach(asked, (a) =>
    a.status !== "pending" ? Effect.succeed(a) : Effect.map(
      allowed(user, "approvals/decide", approvalRef(a), { separation_of_duties: settings.separationOfDuties }),
      (canDecide) => ({ ...a, canDecide })
    ), { concurrency: "unbounded" })
  const question = questionOf(run, events)
  const traceId = runTrace(run.id).traceId
  return {
    run,
    audit,
    events,
    approvals,
    canKill,
    ...(canReply ? { reply: question === undefined ? {} : { question } } : {}),
    trace: { id: traceId, ...(traceUi ? { url: `${traceUi.replace(/\/+$/, "")}/trace/${traceId}` } : {}) }
  } satisfies RunDetail
})

const MessageBody = Schema.Struct({
  text: Schema.NonEmptyString.check(Schema.isMaxLength(MAX_MESSAGE)),
  /** Which question this answers, so a second send or a stale page answers no other. */
  question: Schema.Number
})

/** A person's answer in a conversation they started. */
export const sendMessage = Effect.fn("api.sendMessage")(function*(user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  const { text, question } = yield* parse(MessageBody, body)
  const events = yield* store((s) => s.listRunEvents(run.id))
  if (questionOf(run, events) !== question) {
    return yield* Effect.fail(new Conflict({ reason: "the agent is not waiting for this answer" }))
  }
  const controller = yield* ControllerTag
  yield* controller.deliverMessage(run.id, { step: question, text, by: user.id })
  return { ok: true }
})

/** Ends a conversation: the run is stopped, whatever it was doing. */
export const endConversation = Effect.fn("api.endConversation")(function*(user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  const controller = yield* ControllerTag
  yield* controller.kill(run.id)
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: `ended by ${user.id}` }
  yield* store((s) => s.appendAudit(entry))
  return { ok: true }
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

/** The saved integrations an agent's tools come from: a tool named `<integration>.<operation>`. */
const readBy = (agent: Agent | undefined, integrations: readonly ApiIntegration[]) => {
  const read = new Set((agent?.tools ?? []).map((t) => t.name.split(".")[0]))
  return integrations.filter((i) => read.has(i.id)).sort((a, b) => a.id.localeCompare(b.id))
}

const versionsBy = (versions: readonly Version[]) => Object.fromEntries(versions.map((v) => [v.name, v.hash]))

/**
 * The release in force for a job: the exact versions of the job, of its agent and of the APIs the agent reads. A tool
 * named `<integration>.<operation>` comes from the saved integration of that id: where it calls, with which key, and
 * every operation as the administrator described it.
 */
export const releaseOf = (job: Job, agent: Agent | undefined, integrations: readonly ApiIntegration[]): Version => {
  const read = readBy(agent, integrations).map(integrationVersion)
  return releaseVersion(job.id, {
    job: jobHash(job),
    ...(agent?.specHash ? { agent: agent.specHash } : {}),
    ...(read.length > 0 ? { integrations: versionsBy(read) } : {})
  })
}

/** What a run is given of its release: what it compares with what the worker serves. */
export const runRelease = (release: Version) => {
  const { job: _, ...served } = release.content as Release
  return { id: release.hash, ...served }
}

/**
 * Is the manager's admission still about what is deployed now? Another release in force (the definition, the agent's
 * spec or an API it reads changed) makes it stale, and so do other keys.
 */
export const admissionStatus = (
  job: Job,
  admission: JobAdmission | undefined,
  agent: Agent | undefined,
  integrations: readonly ApiIntegration[],
  currentBindings?: string
): AdmissionStatus => {
  if (!admission) return "not_admitted"
  if (admission.release !== releaseOf(job, agent, integrations).hash) return "stale"
  if (admission.bindingsHash && currentBindings && admission.bindingsHash !== currentBindings) return "stale"
  return "admitted"
}

/**
 * What a manager approves about keys: for every model key and database slot, the name in force for this job and where it
 * is set.
 */
export const jobBindingsHash = (scopes: Scopes, bindings: readonly Binding[], job: Job): string => {
  const slots = [...new Set([...Object.keys(scopes.organization), ...bindings.map((b) => b.slot)])]
    .filter((slot) => isLlmSlot(slot) || isDbSlot(slot)).sort()
  const target = { tenant: job.tenant, team: job.team, jobId: job.id }
  const inForce = slots.flatMap((slot) => {
    const e = resolve(scopes, bindings, target, slot).effective
    return e ? [[slot, e.level, e.secret]] : []
  })
  return `sha256:${createHash("sha256").update(canonical(inForce)).digest("hex")}`
}

/** Everything Cedar and the console need to know about one job. */
const jobContext = (
  job: Job,
  admissions: readonly JobAdmission[],
  agents: readonly Agent[],
  integrations: readonly ApiIntegration[],
  currentBindings: string
) => {
  const admission = admissions.find((a) => a.jobId === job.id && a.tenant === job.tenant)
  const agent = agents.find((a) => a.id === job.agentId)
  const status = admissionStatus(job, admission, agent, integrations, currentBindings)
  const grants = status === "admitted" ? admission!.grants : NO_GRANTS
  const ref: ResourceRef = {
    type: "Job",
    id: job.id,
    tenant: job.tenant,
    job: { admitted: status === "admitted", ...grants }
  }
  return { admission, status, grants, ref, release: releaseOf(job, agent, integrations) }
}

/** A tenant's jobs: those in git and those made in the console. A job in git wins its id. */
export const tenantJobs = (tenant: string) => Effect.gen(function*() {
  const git = yield* JobsTag
  const made = (yield* store((s) => s.listJobDefinitions(tenant))).map((d) => d.job)
  return [...git.filter((j) => j.tenant === tenant), ...made.filter((j) => !git.some((g) => g.id === j.id))]
})

const tenantJobContexts = (user: User) => Effect.gen(function*() {
  const mine = yield* tenantJobs(user.tenant)
  const admissions = yield* store((s) => s.listAdmissions(user.tenant))
  const agents = yield* store((s) => s.listAgents(user.tenant))
  const integrations = yield* store((s) => s.listIntegrations(user.tenant))
  const bindings = yield* store((s) => s.listBindings(user.tenant))
  const scopes = yield* ScopesTag
  return mine.map((job) => ({
    job,
    ...jobContext(job, admissions, agents, integrations, jobBindingsHash(scopes, bindings, job))
  }))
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
  const made = yield* store((s) => s.listAgentDefinitions(user.tenant))
  const git = yield* JobsTag
  // What the agent is, as far as the API knows: the console's words when it wrote them, else what a worker registered.
  const agentOf = (id: string): JobView["agent"] => {
    const spec = made.find((d) => d.id === id)?.spec
    if (spec) return { name: spec.name, tools: [...spec.tools], instructions: spec.instructions }
    const known = agents.find((a) => a.id === id)
    return known && { name: known.name, tools: known.tools.map((t) => t.name) }
  }
  return visible.map(({ job: j, status, admission, release }): JobView => ({
    id: j.id,
    name: j.name,
    description: j.description,
    agentId: j.agentId,
    manual: j.manual,
    origin: git.some((g) => g.id === j.id) ? "git" : "console",
    input: { ...j.input },
    agent: agentOf(j.agentId),
    ...(j.test ? { test: { expect: { ...j.test.expect } } } : {}),
    release: release.hash,
    admission: {
      status,
      grants: admission?.grants,
      approvedBy: admission?.approvedBy,
      approvedAt: admission?.approvedAt,
      waivedTools: admission?.waivedTools,
      ...(admission
        ? {
          versions: {
            release: admission.release,
            job: admission.definitionHash,
            agent: admission.agentSpecHash,
            integrations: admission.integrationVersions
          }
        }
        : {})
    },
    chat: agents.find((a) => a.id === j.agentId)?.conversation === true,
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
  const git = yield* JobsTag
  const made = yield* store((s) => s.listAllJobDefinitions())
  const out: ScheduledJob[] = []
  for (const tenant of new Set([...git.map((j) => j.tenant), ...made.map((d) => d.tenant)])) {
    const admissions = yield* store((s) => s.listAdmissions(tenant))
    const agents = yield* store((s) => s.listAgents(tenant))
    const integrations = yield* store((s) => s.listIntegrations(tenant))
    const bindings = yield* store((s) => s.listBindings(tenant))
    const scopes = yield* ScopesTag
    for (const j of yield* tenantJobs(tenant)) {
      const c = jobContext(j, admissions, agents, integrations, jobBindingsHash(scopes, bindings, j))
      if (c.status === "admitted") {
        out.push({ job: j, approvalWaivers: c.admission!.waivedTools, release: runRelease(c.release) })
      }
    }
  }
  return out
})

/** Makes Temporal's schedules match what is admitted: at startup and after anything that can change that. */
export const reconcileSchedules = Effect.gen(function*() {
  const controller = yield* ControllerTag
  const { lock, owed } = yield* SchedulesTag
  yield* Effect.gen(function*() {
    yield* Ref.set(owed, false)
    yield* controller.syncSchedules(yield* activeJobs)
  }).pipe(Effect.onError(() => Ref.set(owed, true)), Semaphore.withPermit(lock))
})

/**
 * Manual trigger. Authorized by the manager's run grant, not by a per-run approval. The human becomes the requester,
 * so separation of duties still keeps them from approving their own writes inside the run.
 */
const RunBody = Schema.Struct({
  /** The first thing the person says, for a job whose agent holds a conversation. */
  message: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(MAX_MESSAGE)))
})

export const runJob = Effect.fn("api.runJob")(function*(user: User, id: string, body: unknown = {}) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref, release } = yield* ownJob(user, id)
  yield* require_(user, "jobs/run", ref)
  if (!job.manual) return yield* Effect.fail(new Conflict({ reason: "this job is not started by hand" }))
  const agent = (yield* store((s) => s.listAgents(user.tenant))).find((a) => a.id === job.agentId)
  if (!agent) return yield* Effect.fail(new Conflict({ reason: "agent is not registered" }))
  // The one part of a run's input a person writes themselves, and only where the agent is there to talk to them.
  const { message } = yield* parse(RunBody, body)
  if (message !== undefined && !agent.conversation) {
    return yield* Effect.fail(new BadRequest({ reason: "this job takes no message" }))
  }
  const input = message === undefined ? job.input : { ...job.input, message }
  if (agent.conversation && typeof input.message !== "string") {
    return yield* Effect.fail(new BadRequest({ reason: "say something to start" }))
  }
  const runId = `run-${job.id}-${yield* Effect.sync(() => randomUUID())}`
  const controller = yield* ControllerTag
  yield* controller.start(runId, {
    agentId: job.agentId,
    tenant: job.tenant,
    requester: user.id,
    input,
    jobId: job.id,
    jobVersion: jobHash(job),
    // Only an admitted job gets this far, so the release in force is the admitted one.
    release: runRelease(release)
  })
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
  const { waiveApproval = [], release: seen, ...grants } = yield* parse(AdmitBodySchema, body)
  const agent = (yield* store((s) => s.listAgents(user.tenant))).find((a) => a.id === job.agentId)
  const integrations = yield* store((s) => s.listIntegrations(job.tenant))
  // Only the person who starts a run may answer in it, so one nobody starts would wait for nobody.
  if (agent?.conversation && (job.schedule || job.push)) {
    return yield* Effect.fail(
      new Conflict({ reason: "this agent talks with a person, so its job cannot have a schedule or a webhook" })
    )
  }
  const release = releaseOf(job, agent, integrations)
  if (seen !== release.hash) {
    return yield* Effect.fail(
      new Conflict({ reason: "this job, its agent or an API it reads changed since you looked: read it again" })
    )
  }
  // Admitted only once a worker serves the release: a console agent as it was written, the APIs as they are saved.
  const made = (yield* store((s) => s.listAgentDefinitions(user.tenant))).find((d) => d.id === job.agentId)
  const read = readBy(agent, integrations).map(integrationVersion)
  if (
    (made && agent?.specHash !== specHash(made.spec)) ||
    canonicalHash(agent?.integrations ?? {}) !== canonicalHash(versionsBy(read))
  ) {
    return yield* Effect.fail(
      new Conflict({ reason: "the worker has not picked up the agent and its APIs as they are now: try again shortly" })
    )
  }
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
  // What is admitted is kept, so it can be read again whatever later happens to the names that point at it.
  yield* Effect.forEach(
    [jobVersion(job), ...(made ? [agentVersion(made.spec)] : []), ...read, release],
    (v) => keepVersion(job.tenant, user.id, v),
    { discard: true }
  )
  const approvedAt = yield* nowIso
  const admission: JobAdmission = {
    tenant: job.tenant,
    jobId: job.id,
    definitionHash: jobHash(job),
    agentSpecHash: agent?.specHash,
    grants: { view: [...grants.view], edit: [...grants.edit], run: [...grants.run] },
    waivedTools: waived,
    approvedBy: user.id,
    approvedAt,
    bindingsHash: jobBindingsHash(yield* ScopesTag, yield* store((s) => s.listBindings(job.tenant)), job),
    release: release.hash,
    ...(read.length > 0 ? { integrationVersions: versionsBy(read) } : {})
  }
  yield* store((s) => s.putAdmission(admission))
  yield* store((s) =>
    s.appendAudit({
      runId: "-",
      ts: approvedAt,
      step: "job.admitted",
      outcome: `${job.id} by ${user.id}; release ${release.hash}; view ${grants.view.join(",") || "-"}; edit ${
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

// ---- Keys and settings by scope (scopes.ts) ----

type OwnScope = { level: Binding["level"]; scopeId: string; team?: string | undefined; jobId?: string | undefined }

/** The tenant, its teams and its jobs, as far as this customer's levels go. */
const ownScopes = (user: User) => Effect.gen(function*() {
  const scopes = yield* ScopesTag
  const teams = scopes.tenants[user.tenant]?.teams ?? []
  const jobs = yield* tenantJobs(user.tenant)
  const all: OwnScope[] = [
    { level: "tenant", scopeId: "" },
    ...teams.map((team): OwnScope => ({ level: "team", scopeId: team, team })),
    ...jobs.map((j): OwnScope => ({ level: "job", scopeId: j.id, team: j.team, jobId: j.id }))
  ]
  return all.filter((s) => scopes.levels.includes(s.level))
})

const scopeRef = (user: User, s: OwnScope, overrideAllowed: boolean): ResourceRef => ({
  type: "ConfigScope",
  id: `${user.tenant}/${s.level}/${s.scopeId}`,
  tenant: user.tenant,
  scope: { level: s.level, overrideAllowed }
})

/** Writing needs config/write, and also config/override when a wider level already set this slot (or closed it). */
const mayBind = (user: User, s: OwnScope, slot: string) => Effect.gen(function*() {
  const scopes = yield* ScopesTag
  const bindings = yield* store((x) => x.listBindings(user.tenant))
  if (!levelsFor(scopes, slot).includes(s.level)) return false
  const above = resolve(scopes, bindings, { tenant: user.tenant, team: s.team, jobId: s.jobId }, slot, s.level)
  const ref = scopeRef(user, s, above.open)
  if (!(yield* allowed(user, "config/write", ref))) return false
  return above.open && !above.effective ? true : yield* allowed(user, "config/override", ref)
})

export const getConfig = (user: User) => Effect.gen(function*() {
  yield* require_(user, "config/read", scopeRef(user, { level: "tenant", scopeId: "" }, true))
  const scopes = yield* ScopesTag
  const bindings = yield* store((s) => s.listBindings(user.tenant))
  const serverSlots = (yield* PluginsTag).list().flatMap((p) => p.secrets.map((x) => x.slot))
  const slots = [
    ...new Set([
      "llm.anthropic.apiKey",
      "llm.openai.apiKey",
      ...Object.keys(scopes.organization),
      ...serverSlots,
      ...(scopes.tenants[user.tenant]?.databases ?? []).map(dbSlot),
      ...bindings.map((x) => x.slot)
    ])
  ].sort()
  const views: ScopeView[] = []
  for (const s of yield* ownScopes(user)) {
    const target = { tenant: user.tenant, team: s.team, jobId: s.jobId }
    const own = slots.filter((slot) => levelsFor(scopes, slot).includes(s.level))
    views.push({
      level: s.level,
      scopeId: s.scopeId,
      slots: yield* Effect.forEach(own, (slot) => Effect.gen(function*() {
        const mine = bindings.find((b) => b.level === s.level && b.scopeId === s.scopeId && b.slot === slot)
        const narrower = s.level === "tenant" ? "team" : s.level === "team" ? "job" : undefined
        const e = resolve(scopes, bindings, target, slot, narrower).effective
        return {
          slot,
          ...(e ? { effective: { level: e.level, secret: e.secret } } : {}),
          ...(mine
            ? { own: { secret: mine.secret, allowOverride: mine.allowOverride, setBy: mine.setBy, setAt: mine.setAt } }
            : {}),
          canSet: yield* mayBind(user, s, slot)
        }
      }))
    })
  }
  return {
    levels: [...scopes.levels],
    secrets: [...(scopes.tenants[user.tenant]?.secrets ?? [])],
    scopes: views
  } satisfies ConfigView
})

const BindingKey = Schema.Struct({
  level: Schema.Literals(["tenant", "team", "job"]),
  scopeId: Schema.String,
  slot: SlotSchema
})
const BindingBody = Schema.Struct({ ...BindingKey.fields, secret: Schema.String, allowOverride: Schema.Boolean })

const findScope = (user: User, level: string, id: string) => Effect.gen(function*() {
  const found = (yield* ownScopes(user)).find((s) => s.level === level && s.scopeId === id)
  return found ?? (yield* Effect.fail(new NotFound()))
})

const auditBinding = (user: User, b: { level: string; scopeId: string; slot: string }, what: string, ts: string) =>
  store((s) =>
    s.appendAudit({
      runId: "-",
      ts,
      step: "config.binding",
      outcome: `${user.tenant} ${b.level}${b.scopeId ? ` ${b.scopeId}` : ""} ${b.slot} ${what} by ${user.id}`
    })
  )

export const putBinding = Effect.fn("api.putBinding")(function*(user: User, body: unknown) {
  const b = yield* parse(BindingBody, body)
  const scope = yield* findScope(user, b.level, b.scopeId)
  if (!(yield* mayBind(user, scope, b.slot))) return yield* Effect.fail(new Forbidden())
  const scopes = yield* ScopesTag
  if (isDbSlot(b.slot) && !scopes.tenants[user.tenant]?.databases?.map(dbSlot).includes(b.slot)) {
    return yield* Effect.fail(new BadRequest({ reason: "this tenant has no such data source" }))
  }
  if (!scopes.tenants[user.tenant]?.secrets.includes(b.secret)) {
    return yield* Effect.fail(new BadRequest({ reason: "not a secret name this tenant may use" }))
  }
  const setAt = yield* nowIso
  yield* store((s) => s.putBinding({ ...b, tenant: user.tenant, setBy: user.id, setAt }))
  yield* auditBinding(user, b, `set to ${b.secret}${b.allowOverride ? "" : " (no override below)"}`, setAt)
  yield* reconcileSchedules // a job whose key changed is out of the catalog until admitted again
  return { ok: true }
})

export const deleteBinding = Effect.fn("api.deleteBinding")(function*(user: User, body: unknown) {
  const b = yield* parse(BindingKey, body)
  const scope = yield* findScope(user, b.level, b.scopeId)
  yield* require_(user, "config/write", scopeRef(user, scope, true))
  yield* store((s) => s.deleteBinding({ ...b, tenant: user.tenant }))
  yield* auditBinding(user, b, "removed", yield* nowIso)
  yield* reconcileSchedules
  return { ok: true }
})

const ResolveBody = Schema.Struct({
  tenant: Schema.NonEmptyString,
  jobId: Schema.optional(Schema.String),
  slot: SlotSchema
})

/** For the platform's own services: which secret NAME applies. No binding is an answer, not an error. */
export const resolveBinding = (body: unknown) => Effect.gen(function*() {
  const q = yield* parse(ResolveBody, body)
  const scopes = yield* ScopesTag
  const job = (yield* tenantJobs(q.tenant)).find((j) => j.id === q.jobId)
  const bindings = yield* store((s) => s.listBindings(q.tenant))
  // A job this API does not know gets no database: it must not inherit the tenant's login.
  if (isDbSlot(q.slot) && q.jobId && !job) return {}
  const e = resolve(scopes, bindings, { tenant: q.tenant, team: job?.team, jobId: job?.id }, q.slot).effective
  // Nor does a job that needs its own login, when only a shared one is bound.
  if (isDbSlot(q.slot) && job?.ownDatabaseLogin && e?.level !== "job") return {}
  return e ? { secret: e.secret, level: e.level } : {}
})

// ---- Catalog servers: granted by a tenant admin, installed by the installer (never by this process) ----

const pluginRef = (user: User, id: string): ResourceRef => ({ type: "Plugin", id, tenant: user.tenant })

const grantsOf = (tenant: string) =>
  Effect.map(store((s) => s.listGrants()), (all) => all.filter((g) => g.tenant === tenant))

export const listPlugins = (user: User) => Effect.gen(function*() {
  const catalog = (yield* PluginsTag).list()
  const grants = yield* grantsOf(user.tenant)
  const agents = yield* store((s) => s.listAgents(user.tenant))
  const visible = yield* filterAllowed([...catalog], (p) => allowed(user, "plugins/read", pluginRef(user, p.id)))
  return yield* Effect.forEach(visible, (p) => Effect.gen(function*() {
    const grant = grants.find((g) => g.serverId === p.id)
    const names = new Set(p.tools.map((t) => t.name))
    return {
      ...p,
      ...(grant ? { grant } : {}),
      stale: grant !== undefined && grant.entryHash !== p.hash,
      usedBy: agents.filter((a) => a.tools.some((t) => names.has(t.name))).map((a) => a.id),
      canGrant: yield* allowed(user, "plugins/grant", pluginRef(user, p.id))
    } satisfies PluginView
  }))
})

const ownPlugin = (user: User, id: string) => Effect.gen(function*() {
  const found = (yield* PluginsTag).list().find((p) => p.id === id)
  if (!found) return yield* Effect.fail(new NotFound())
  yield* require_(user, "plugins/read", pluginRef(user, id))
  return found
})

const auditPlugin = (user: User, what: string, ts: string) =>
  store((s) => s.appendAudit({ runId: "-", ts, step: "plugin", outcome: `${user.tenant} ${what} by ${user.id}` }))

const GrantBody = Schema.Struct({
  entryHash: Schema.String,
  tools: Schema.Array(Schema.String),
  reason: Schema.NonEmptyString.check(Schema.isMaxLength(500))
})

export const grantPlugin = Effect.fn("api.grantPlugin")(function*(user: User, id: string, body: unknown) {
  const plugin = yield* ownPlugin(user, id)
  yield* require_(user, "plugins/grant", pluginRef(user, id))
  const { entryHash, tools, reason } = yield* parse(GrantBody, body)
  if (entryHash !== plugin.hash) {
    return yield* Effect.fail(new Conflict({ reason: "the catalog entry changed since you reviewed it" }))
  }
  const names = new Set(plugin.tools.map((t) => t.name))
  if (tools.length === 0 || tools.some((t) => !names.has(t))) {
    return yield* Effect.fail(new BadRequest({ reason: "choose at least one of the entry's tools" }))
  }
  const scopes = yield* ScopesTag
  const bindings = yield* store((s) => s.listBindings(user.tenant))
  const unbound = plugin.secrets.find((x) => !resolve(scopes, bindings, { tenant: user.tenant }, x.slot).effective)
  if (unbound) return yield* Effect.fail(new BadRequest({ reason: `bind a secret for ${unbound.slot} first` }))
  const previous = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  const at = yield* nowIso
  const grant: Grant = {
    tenant: user.tenant,
    serverId: id,
    entryHash,
    tools: [...new Set(tools)],
    reason,
    grantedBy: user.id,
    grantedAt: at,
    desired: "installed",
    revision: (previous?.revision ?? 0) + 1,
    phase: "pending",
    steps: [],
    updatedAt: at
  }
  yield* store((s) => s.putGrant(grant))
  yield* auditPlugin(user, `${id} ${plugin.version} granted (${grant.tools.join(",")}): ${reason}`, at)
  return { ok: true }
})

export const removePlugin = Effect.fn("api.removePlugin")(function*(user: User, id: string) {
  yield* ownPlugin(user, id)
  yield* require_(user, "plugins/grant", pluginRef(user, id))
  const grant = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  if (!grant) return yield* Effect.fail(new NotFound())
  const at = yield* nowIso
  const { detail: _, healthy: __, ...kept } = grant
  yield* store((s) =>
    s.putGrant({
      ...kept,
      desired: "removed",
      revision: grant.revision + 1,
      phase: "pending",
      steps: [],
      updatedAt: at
    })
  )
  yield* auditPlugin(user, `${id} removal requested`, at)
  return { ok: true }
})

const TryBody = Schema.Struct({
  tool: Schema.String,
  args: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
})

export const tryPlugin = Effect.fn("api.tryPlugin")(function*(user: User, id: string, body: unknown) {
  const plugin = yield* ownPlugin(user, id)
  yield* require_(user, "plugins/try", pluginRef(user, id))
  const { tool, args } = yield* parse(TryBody, body)
  const grant = (yield* grantsOf(user.tenant)).find((g) => g.serverId === id)
  if (!grant || grant.desired !== "installed" || grant.phase !== "ready" || !grant.url) {
    return yield* Effect.fail(new Conflict({ reason: "the server is not installed" }))
  }
  if (grant.entryHash !== plugin.hash || !grant.tools.includes(tool)) {
    return yield* Effect.fail(new Conflict({ reason: "this tool is not granted" }))
  }
  const catalog = yield* PluginsTag
  const result = yield* catalog.call({ serverId: id, url: grant.url, tenant: user.tenant, tool, args })
  // The tool name only: arguments and results are payload.
  yield* auditPlugin(user, `${id} tried ${tool}`, yield* nowIso)
  return { result }
})

/** For a worker: the servers it may connect to for its tenant. */
export const workerGrants = (tenant: string) =>
  Effect.map(
    grantsOf(tenant),
    (grants) =>
      grants.filter((g) => g.desired === "installed" && g.phase === "ready" && g.url)
        .map((g) => ({ serverId: g.serverId, entryHash: g.entryHash, tools: g.tools, url: g.url! }))
  )

/** For the installer: every grant, to install, remove or check. */
export const installerGrants = store((s) => s.listGrants())

const ReportBody = Schema.Struct({
  tenant: Schema.String,
  serverId: Schema.String,
  revision: Schema.Number,
  phase: Schema.Literals(["installing", "ready", "failed", "removed"]),
  steps: Schema.Array(Schema.String),
  detail: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  healthy: Schema.optional(Schema.Boolean)
})

/** Progress from the installer. A report about a decision that has since been replaced is refused. */
export const installerReport = (body: unknown) => Effect.gen(function*() {
  const r = yield* parse(ReportBody, body)
  const grant = (yield* grantsOf(r.tenant)).find((g) => g.serverId === r.serverId)
  const superseded = () => Effect.fail(new Conflict({ reason: "superseded" }))
  if (!grant || grant.revision !== r.revision) return yield* superseded()
  if (r.phase === "removed") {
    if (grant.desired !== "removed") return yield* superseded()
    yield* store((s) => s.deleteGrant(grant))
    return { ok: true }
  }
  const phase = r.phase
  const at = yield* nowIso
  const { detail: _, healthy: __, ...kept } = grant
  const won = yield* store((s) =>
    s.updateGrant({
      ...kept,
      phase,
      steps: [...r.steps],
      updatedAt: at,
      ...(r.detail ? { detail: r.detail.slice(0, 500) } : {}),
      ...(r.url ? { url: r.url } : {}),
      ...(r.healthy !== undefined ? { healthy: r.healthy } : {})
    })
  )
  return won ? { ok: true } : yield* superseded()
})

export const listApprovals = (user: User, status?: Approval["status"]) =>
  Effect.flatMap(
    store((s) => s.listApprovals(user.tenant, status)),
    (list) => filterAllowed(list, (a) => allowed(user, "approvals/read", approvalRef(a)))
  )

const DecisionBody = Schema.Struct({ approved: Schema.Boolean, reason: Schema.optional(Schema.String) })
const SettingsBody = Schema.Struct({ separationOfDuties: Schema.Boolean })
export const parse = <S extends Schema.Decoder<unknown>>(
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
  if (reason) yield* captureContent({ "arc.content.approval.reason": reason })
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
export const ingestEvent = (body: unknown) =>
  Effect.flatMap(parse(RunEventSchema, body), (e) => store((s) => s.appendRunEvent(e)))
export const ingestApproval = (body: unknown) =>
  Effect.flatMap(parse(ApprovalSchema, body), (a) => Effect.asVoid(store((s) => s.insertApprovalIfAbsent(a)))) // retries must not reopen a decided approval

/**
 * A worker announces its agent. Written and audited only when something changed, since workers repeat it. A change can
 * make a job stale, so schedules are checked again; if that fails, the next announcement tries once more.
 */
export const ingestAgent = (body: unknown) =>
  Effect.gen(function*() {
    const registration = yield* parse(AgentRegistrationSchema, body)
    const agent = toAgent(registration)
    // A worker that has not yet noticed a deletion must not bring the agent back.
    if (agent.source === "console") {
      const made = yield* store((s) => s.listAgentDefinitions(agent.tenant))
      if (!made.some((d) => d.id === agent.id)) return
    }
    const known = (yield* store((s) => s.listAgents(agent.tenant))).find((a) => a.id === agent.id)
    const changed = !known || canonical(known) !== canonical(agent)
    const { owed } = yield* SchedulesTag
    if (changed) {
      if (registration.spec !== undefined) {
        const spec = yield* Effect.mapError(decodeSpec(registration.spec), (e) => new BadRequest({ reason: e.reason }))
        if (spec.id !== agent.id || specHash(spec) !== agent.specHash) {
          return yield* Effect.fail(new BadRequest({ reason: "the spec does not match its hash" }))
        }
        yield* keepVersion(agent.tenant, "worker", agentVersion(spec))
      }
      yield* Ref.set(owed, true) // before the write, so a repeat still finishes the job if anything below fails
      yield* store((s) => s.upsertAgent(agent))
      const ts = yield* nowIso
      yield* store((s) =>
        s.appendAudit({ runId: "-", ts, step: "agent.registered", outcome: `${agent.id} for ${agent.tenant}` })
      )
    }
    if (changed || (yield* Ref.get(owed))) yield* reconcileSchedules
  })
