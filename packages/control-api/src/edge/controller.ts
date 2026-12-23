import { type RunInput, tenantQueue } from "@agent-platform/arc-runtime"
import type { ApprovalId, JobId, Recording, RunId, TenantId } from "@agent-platform/contracts"
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError
} from "@temporalio/client"
import { Data, Effect, type Scope } from "effect"
import type { RunController, RunRelease, ScheduledJob, ScheduleState } from "../domain/controller"
import { Unavailable } from "../domain/errors"
import { everyMs, type Job, jobHash } from "../domain/jobs"

export type { RunController, ScheduledJob, ScheduleState }

/** A call to Temporal; any failure is `Unavailable`. */
const call = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (cause) => new Unavailable({ cause }) })
const attempt = (f: () => Promise<unknown>) => Effect.asVoid(call(f))

/** The one Temporal failure the controller treats as an answer. */
class NoSchedule extends Data.TaggedError("NoSchedule")<{}> {}
/** A start with an id that was used before: not run again. */
class AlreadyStarted extends Data.TaggedError("AlreadyStarted")<{}> {}

/** Schedule calls run this many at a time. */
const SCHEDULE_CONCURRENCY = 4

/**
 * What this platform's schedules are called, so platforms that share a Temporal namespace (SCHEDULE_SCOPE) leave each
 * other's alone: reconciling deletes every schedule of its own that no job wants.
 */
const schedulePrefix = (scope: string | undefined) => {
  if (scope === undefined || scope === "") return "job-"
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(scope)) throw new Error(`not a schedule scope: ${scope}`)
  return `@${scope}.job-`
}
const overlap = {
  skip: ScheduleOverlapPolicy.SKIP,
  buffer_one: ScheduleOverlapPolicy.BUFFER_ONE,
  allow_all: ScheduleOverlapPolicy.ALLOW_ALL
} as const

/** A scheduled run is requested by the schedule itself, never by a human, so separation of duties still applies to whoever approves it. */
export const scheduleRequester = (jobId: JobId) => `schedule:${jobId}`

const scheduleDefinition = (
  { job, approvalWaivers, release }: ScheduledJob,
  s: NonNullable<ScheduledJob["job"]["schedule"]>,
  queueBase: string,
  prefix: string
) => {
  // A job is validated to have exactly one of cron or every; none is a fault here, not a schedule that never fires.
  const spec = s.cron !== undefined
    ? { cronExpressions: [s.cron], timezone: s.timezone }
    : s.every !== undefined
    ? { intervals: [{ every: everyMs(s.every) }], timezone: s.timezone }
    : undefined
  return spec && {
    spec,
    action: {
      type: "startWorkflow" as const,
      workflowType: "agentRun",
      taskQueue: tenantQueue(queueBase, job.tenant),
      workflowId: `${prefix}${job.id}`,
      args: [{
        agentId: job.agentId,
        tenant: job.tenant,
        requester: scheduleRequester(job.id),
        input: job.input,
        jobId: job.id,
        jobVersion: jobHash(job),
        release,
        approvalWaivers: [...approvalWaivers]
      }]
    },
    policies: { overlap: overlap[s.overlap] }
  }
}

/** `queueBase`: each tenant's runs go on `<queueBase>.<tenant>`, which only that tenant's workers poll. */
const CLOSED: ReadonlySet<string> = new Set(["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"])

/** The run's workflow as Temporal has it; none when it knows no such run. */
const workflowOf = (client: Client, runId: RunId) =>
  call(() =>
    client.workflow.getHandle(runId).describe().catch((e: unknown) => {
      if (e instanceof WorkflowNotFoundError) return undefined
      throw e
    })
  )

const fromClient = (client: Client, queueBase: string, prefix: string): RunController => ({
  ping: () => attempt(() => client.workflowService.getSystemInfo({})),
  deliverApproval: (runId, d) => attempt(() => client.workflow.getHandle(runId).signal("approval", d)),
  kill: (runId) => attempt(() => client.workflow.getHandle(runId).signal("kill")),
  // Only what is known to be over is not open: a paused one, or a status this client does not know, is still going.
  isOpen: (runId) => Effect.map(workflowOf(client, runId), (w) => w !== undefined && !CLOSED.has(w.status.name)),
  isRunOf: (runId, tenant) =>
    Effect.map(workflowOf(client, runId), (w) => w?.taskQueue === tenantQueue(queueBase, tenant)),
  deliverMessage: (runId, m) => attempt(() => client.workflow.getHandle(runId).signal("message", m)),
  // REJECT_DUPLICATE: a second start with the same id is not run again, even after the first finished (retention permitting).
  start: (runId, input) =>
    Effect.tryPromise({
      try: () =>
        client.workflow.start("agentRun", {
          taskQueue: tenantQueue(queueBase, input.tenant),
          workflowId: runId,
          args: [input],
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE
        }),
      catch: (cause) =>
        cause instanceof WorkflowExecutionAlreadyStartedError ? new AlreadyStarted() : new Unavailable({ cause })
    }).pipe(
      Effect.as({ started: true }),
      Effect.catchTag("AlreadyStarted", () => Effect.succeed({ started: false }))
    ),
  syncSchedules: (jobs) =>
    Effect.gen(function*() {
      const wanted = new Map<string, { scheduled: ScheduledJob; schedule: NonNullable<Job["schedule"]> }>(
        jobs.flatMap((j) =>
          j.job.schedule ? [[`${prefix}${j.job.id}`, { scheduled: j, schedule: j.job.schedule }] as const] : []
        )
      )
      // One job's schedule that cannot be set must not stop the others: each is tried, and the failures reported once
      // all are done (the caller tries again later).
      const failed: string[] = []
      yield* Effect.forEach(wanted, ([id, { scheduled, schedule }]) => {
        const def = scheduleDefinition(scheduled, schedule, queueBase, prefix)
        if (!def) {
          failed.push(scheduled.job.id)
          return Effect.logError(`job ${scheduled.job.id}: schedule has no cron or every`)
        }
        return Effect.tryPromise({
          // keep paused/running as the operators left it
          try: () => client.schedule.getHandle(id).update((prev) => ({ ...def, state: prev.state })),
          catch: (cause) => cause instanceof ScheduleNotFoundError ? new NoSchedule() : new Unavailable({ cause })
        }).pipe(
          Effect.catchTag("NoSchedule", () =>
            attempt(() =>
              client.schedule.create({
                scheduleId: id,
                ...def,
                state: { paused: schedule.startPaused ?? false, note: "created from git" }
              })
            )),
          Effect.catch((e) =>
            Effect.sync(() => failed.push(scheduled.job.id)).pipe(
              Effect.andThen(Effect.logError(`the schedule of job ${scheduled.job.id} cannot be set`, e))
            )
          )
        )
      }, { concurrency: SCHEDULE_CONCURRENCY, discard: true })
      const found = yield* call(async () => {
        const ids: string[] = []
        for await (const f of client.schedule.list()) ids.push(f.scheduleId)
        return ids
      })
      yield* Effect.forEach(
        found.filter((id) => id.startsWith(prefix) && !wanted.has(id)),
        (id) =>
          attempt(() =>
            client.schedule.getHandle(id).delete().catch((e: unknown) => {
              // Temporal's list lags, so it may name one that is already gone: that is what was wanted.
              if (!(e instanceof ScheduleNotFoundError)) throw e
            })
          ),
        { concurrency: SCHEDULE_CONCURRENCY, discard: true }
      )
      if (failed.length > 0) {
        return yield* Effect.fail(new Unavailable({ cause: `schedules not set for ${failed.sort().join(", ")}` }))
      }
    }),
  scheduleStates: (jobIds) =>
    Effect.forEach(jobIds, (id) =>
      Effect.tryPromise({
        try: () => client.schedule.getHandle(`${prefix}${id}`).describe(),
        catch: (cause) => cause instanceof ScheduleNotFoundError ? new NoSchedule() : new Unavailable({ cause })
      }).pipe(
        Effect.map((d): [string, ScheduleState][] => [[id, {
          paused: d.state.paused,
          nextRuns: d.info.nextActionTimes.slice(0, 3).map((t) => t.toISOString()),
          lastRunAt: d.info.recentActions.at(-1)?.takenAt.toISOString()
        }]]),
        Effect.catchTag("NoSchedule", () => Effect.succeed([])) // no schedule: no state
      ), { concurrency: SCHEDULE_CONCURRENCY }).pipe(Effect.map((pairs) => Object.fromEntries(pairs.flat()))),
  setSchedulePaused: (jobId, paused, note) => attempt(async () => {
    const h = client.schedule.getHandle(`${prefix}${jobId}`)
    await (paused ? h.pause(note) : h.unpause(note))
  })
})

/** Scoped Temporal adapter: the connection is closed when the scope ends (graceful shutdown). */
export const temporalControllerScoped = (
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  queueBase = process.env.TASK_QUEUE ?? "agent-runs",
  scope = process.env.SCHEDULE_SCOPE
): Effect.Effect<RunController, Unavailable, Scope.Scope> =>
  Effect.gen(function*() {
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => Connection.connect({ address }), catch: (cause) => new Unavailable({ cause }) }),
      (c) => Effect.promise(() => c.close().catch(() => {})) // a finalizer never fails
    )
    const prefix = yield* Effect.try({ try: () => schedulePrefix(scope), catch: (cause) => new Unavailable({ cause }) })
    return fromClient(new Client({ connection }), queueBase, prefix)
  })

/** Temporal adapter, unscoped (tests): run id == workflow id; signals match the refund workflow ("approval", "kill"). */
export async function createTemporalController(
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  queueBase = process.env.TASK_QUEUE ?? "agent-runs",
  scope = process.env.SCHEDULE_SCOPE,
  namespace?: string
): Promise<RunController> {
  const prefix = schedulePrefix(scope)
  const client = new Client({ connection: await Connection.connect({ address }), ...(namespace ? { namespace } : {}) })
  return fromClient(client, queueBase, prefix)
}

export class RecordingController implements RunController {
  ping: RunController["ping"] = () => Effect.void
  approvals: Array<{ runId: RunId; approvalId: ApprovalId; approved: boolean; approver: string }> = []
  kills: RunId[] = []
  /** Runs whose workflow is over. */
  closed = new Set<RunId>()
  isOpen: RunController["isOpen"] = (runId) => Effect.sync(() => !this.closed.has(runId))
  isRunOf: RunController["isRunOf"] = (runId, tenant) =>
    Effect.sync(() => this.started.some((s) => s.runId === runId && s.tenant === tenant))
  messages: Array<{ runId: RunId; step: number; text: string; by: string }> = []
  started: Array<
    {
      runId: RunId
      agentId: string
      tenant: TenantId
      requester: string
      input: Record<string, string | number | boolean>
      jobId?: JobId
      release?: RunRelease
      trial?: { agent?: string }
      replay?: { test: string; recording: Recording }
    }
  > = []
  synced: ScheduledJob[][] = []
  paused = new Map<JobId, boolean>()
  states: Record<string, ScheduleState> = {}
  start: RunController["start"] = (runId, input) => Effect.sync(() => {
    if (this.started.some((s) => s.runId === runId)) return { started: false } // same id, same as Temporal's REJECT_DUPLICATE
    this.started.push({ runId, ...input })
    return { started: true }
  })
  syncSchedules: RunController["syncSchedules"] = (jobs) =>
    Effect.sync(() => {
      this.synced.push([...jobs])
    })
  scheduleStates: RunController["scheduleStates"] = (ids) => Effect.sync(() => Object.fromEntries(ids.flatMap((id) => {
    const base = this.states[id]
    return base || this.paused.has(id)
      ? [[id, { nextRuns: [], ...base, paused: this.paused.get(id) ?? base?.paused ?? false }]]
      : []
  })))
  setSchedulePaused: RunController["setSchedulePaused"] = (id, paused) =>
    Effect.sync(() => {
      this.paused.set(id, paused)
    })
  deliverApproval: RunController["deliverApproval"] = (runId, d) =>
    Effect.sync(() => {
      this.approvals.push({ runId, ...d })
    })
  kill = (runId: RunId) =>
    Effect.sync(() => {
      this.kills.push(runId)
    })
  deliverMessage = (runId: RunId, m: { step: number; text: string; by: string }) =>
    Effect.sync(() => {
      this.messages.push({ runId, ...m })
    })
}
