import type { RunInput } from "@agent-platform/arc-runtime"
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy
} from "@temporalio/client"
import { Effect, type Scope } from "effect"
import { Unavailable } from "./errors"
import { everyMs, type Job, jobHash } from "./jobs"

type RunRelease = NonNullable<RunInput["release"]>

// Port to the durable-step engine, so the API does not depend on Temporal directly.
/** A job that may have a schedule, with the approvals its admission waived for scheduled runs. */
export interface ScheduledJob {
  job: Job
  approvalWaivers: readonly string[]
  /** The admitted release, which every run of the schedule is held to. */
  release: RunRelease
}

export interface ScheduleState {
  paused: boolean
  nextRuns: string[]
  lastRunAt?: string
}

export interface RunController {
  /** Starts an agent run. Run id == workflow id. `requester` is the human who asked, or `schedule:<jobId>` for a scheduled run. */
  start(
    runId: string,
    input: {
      agentId: string
      tenant: string
      requester: string
      input: Record<string, string | number | boolean>
      /** The job being run, when one is: keys bound to it (or its team) apply. */
      jobId?: string
      /** Which version of that job. */
      jobVersion?: string
      /** The release the run must use: a worker serving anything else does not carry it out. */
      release?: RunRelease
    }
  ): Effect.Effect<{ started: boolean }, Unavailable>
  /** Makes the schedules match the jobs (create or update; schedules of removed jobs are deleted). Never changes a paused/running state. */
  syncSchedules(jobs: readonly ScheduledJob[]): Effect.Effect<void, Unavailable>
  scheduleStates(jobIds: readonly string[]): Effect.Effect<Record<string, ScheduleState>, Unavailable>
  setSchedulePaused(jobId: string, paused: boolean, note: string): Effect.Effect<void, Unavailable>
  deliverApproval(
    runId: string,
    decision: { approvalId: string; approved: boolean; approver: string }
  ): Effect.Effect<void, Unavailable>
  /** A person's answer to the question a conversation is waiting on, named by its step. */
  deliverMessage(runId: string, message: { step: number; text: string; by: string }): Effect.Effect<void, Unavailable>
  kill(runId: string): Effect.Effect<void, Unavailable>
}

const attempt = (f: () => Promise<unknown>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new Unavailable({ cause }) }).pipe(Effect.asVoid)

const SCHEDULE_PREFIX = "job-"
const overlap = {
  skip: ScheduleOverlapPolicy.SKIP,
  buffer_one: ScheduleOverlapPolicy.BUFFER_ONE,
  allow_all: ScheduleOverlapPolicy.ALLOW_ALL
} as const

/** A scheduled run is requested by the schedule itself, never by a human, so separation of duties still applies to whoever approves it. */
export const scheduleRequester = (jobId: string) => `schedule:${jobId}`

const scheduleDefinition = ({ job, approvalWaivers, release }: ScheduledJob, taskQueue: string) => {
  const s = job.schedule!
  return {
    spec: s.cron !== undefined
      ? { cronExpressions: [s.cron], timezone: s.timezone }
      : { intervals: [{ every: everyMs(s.every!) }], timezone: s.timezone },
    action: {
      type: "startWorkflow" as const,
      workflowType: "agentRun",
      taskQueue,
      workflowId: `${SCHEDULE_PREFIX}${job.id}`,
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

const fromClient = (client: Client, taskQueue: string): RunController => ({
  deliverApproval: (runId, d) => attempt(() => client.workflow.getHandle(runId).signal("approval", d)),
  kill: (runId) => attempt(() => client.workflow.getHandle(runId).signal("kill")),
  deliverMessage: (runId, m) => attempt(() => client.workflow.getHandle(runId).signal("message", m)),
  // REJECT_DUPLICATE: a second start with the same id is not run again, even after the first finished (retention permitting).
  start: (runId, input) => Effect.tryPromise({
    try: async () => {
      try {
        await client.workflow.start("agentRun", {
          taskQueue,
          workflowId: runId,
          args: [input],
          workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE
        })
        return { started: true }
      } catch (e) {
        if (e instanceof WorkflowExecutionAlreadyStartedError) return { started: false }
        throw e
      }
    },
    catch: (cause) => new Unavailable({ cause })
  }),
  syncSchedules: (jobs) => attempt(async () => {
    const wanted = new Map(jobs.filter((j) => j.job.schedule).map((j) => [`${SCHEDULE_PREFIX}${j.job.id}`, j]))
    for (const [id, scheduled] of wanted) {
      const { job } = scheduled
      const def = scheduleDefinition(scheduled, taskQueue)
      const handle = client.schedule.getHandle(id)
      try {
        await handle.update((prev) => ({ ...def, state: prev.state })) // keep paused/running as the operators left it
      } catch (e) {
        if (!(e instanceof ScheduleNotFoundError)) throw e
        await client.schedule.create({
          scheduleId: id,
          ...def,
          state: { paused: job.schedule!.startPaused ?? false, note: "created from git" }
        })
      }
    }
    for await (const found of client.schedule.list()) {
      if (found.scheduleId.startsWith(SCHEDULE_PREFIX) && !wanted.has(found.scheduleId)) {
        await client.schedule.getHandle(found.scheduleId).delete()
      }
    }
  }),
  scheduleStates: (jobIds) => Effect.tryPromise({
    try: async () => {
      const out: Record<string, ScheduleState> = {}
      for (const id of jobIds) {
        try {
          const d = await client.schedule.getHandle(`${SCHEDULE_PREFIX}${id}`).describe()
          out[id] = {
            paused: d.state.paused,
            nextRuns: d.info.nextActionTimes.slice(0, 3).map((t) => t.toISOString()),
            lastRunAt: d.info.recentActions.at(-1)?.takenAt.toISOString()
          }
        } catch (e) {
          if (!(e instanceof ScheduleNotFoundError)) throw e
        }
      }
      return out
    },
    catch: (cause) => new Unavailable({ cause })
  }),
  setSchedulePaused: (jobId, paused, note) => attempt(async () => {
    const h = client.schedule.getHandle(`${SCHEDULE_PREFIX}${jobId}`)
    await (paused ? h.pause(note) : h.unpause(note))
  })
})

/** Scoped Temporal adapter: the connection is closed when the scope ends (graceful shutdown). */
export const temporalControllerScoped = (
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  taskQueue = process.env.TASK_QUEUE ?? "agent-runs"
): Effect.Effect<RunController, Unavailable, Scope.Scope> =>
  Effect.gen(function*() {
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => Connection.connect({ address }), catch: (cause) => new Unavailable({ cause }) }),
      (c) => Effect.promise(() => c.close())
    )
    return fromClient(new Client({ connection }), taskQueue)
  })

/** Temporal adapter, unscoped (tests): run id == workflow id; signals match the refund workflow ("approval", "kill"). */
export async function createTemporalController(
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  taskQueue = process.env.TASK_QUEUE ?? "agent-runs"
): Promise<RunController> {
  return fromClient(new Client({ connection: await Connection.connect({ address }) }), taskQueue)
}

export class RecordingController implements RunController {
  approvals: Array<{ runId: string; approvalId: string; approved: boolean; approver: string }> = []
  kills: string[] = []
  messages: Array<{ runId: string; step: number; text: string; by: string }> = []
  started: Array<
    {
      runId: string
      agentId: string
      tenant: string
      requester: string
      input: Record<string, string | number | boolean>
    }
  > = []
  synced: ScheduledJob[][] = []
  paused = new Map<string, boolean>()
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
  deliverApproval = (runId: string, d: { approvalId: string; approved: boolean; approver: string }) =>
    Effect.sync(() => {
      this.approvals.push({ runId, ...d })
    })
  kill = (runId: string) =>
    Effect.sync(() => {
      this.kills.push(runId)
    })
  deliverMessage = (runId: string, m: { step: number; text: string; by: string }) =>
    Effect.sync(() => {
      this.messages.push({ runId, ...m })
    })
}
