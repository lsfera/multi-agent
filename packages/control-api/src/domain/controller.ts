import { type RunInput } from "@agent-platform/arc-runtime"
import type {
  ApprovalId,
  JobId,
  ReadCard,
  ReadCardResult,
  Recording,
  RunId,
  TenantId,
  TriedOperation,
  TryOperation
} from "@agent-platform/contracts"
import type { Effect } from "effect"
import type { SchedulesNotSet, Unavailable } from "./errors"
import type { Job } from "./jobs"

export type RunRelease = NonNullable<RunInput["release"]>

// Port to the durable-step engine, so the API does not depend on Temporal directly.
/** A job that may have a schedule, with the approvals its admission waived for scheduled runs. */
export interface ScheduledJob {
  job: Job
  approvalWaivers: readonly string[]
  /** The admitted release, which every run of the schedule is held to. */
  release: RunRelease
  /** Whether it is made paused, for a tenant that comes with its schedules. Unset: as the job says. One there stays as it is. */
  paused?: boolean
}

export interface ScheduleState {
  paused: boolean
  nextRuns: string[]
  lastRunAt?: string
}

/**
 * A run and a schedule are found where their tenant's are, so everything asked about one says whose it is: tenants may
 * have a Temporal namespace each, and then an id alone finds nothing.
 */
export interface RunController {
  /** Whether Temporal answers: readiness asks it, and it is not asked for anything else. */
  ping(): Effect.Effect<void, Unavailable>
  /** Starts an agent run. Run id == workflow id. `requester` is the human who asked, or `schedule:<jobId>` for a scheduled run. */
  start(
    runId: RunId,
    input: {
      agentId: string
      tenant: TenantId
      requester: string
      input: Record<string, string | number | boolean>
      /** The job being run, when one is: keys bound to it (or its team) apply. */
      jobId?: JobId
      /** Which version of that job. */
      jobVersion?: string
      /** The release the run must use: a worker serving anything else does not carry it out. */
      release?: RunRelease
      /** Another agent's call started it: how many calls led here. */
      hops?: number
      /** The most tokens the run may use, when the caller spares less than the agent's own limit. */
      maxTotalTokens?: number
      /** A trial stops at its first write; `agent` is the version tried. */
      trial?: { agent?: string }
      /** A test: its calls, replies and approvals are answered from the recording. `test`: the test's version. */
      replay?: { test: string; recording: Recording }
    }
  ): Effect.Effect<{ started: boolean }, Unavailable>
  /**
   * Has a worker of the tenant make a person's test call of a saved API, and waits for what comes of it, less than a
   * minute. No worker that takes it up in time is an answer too: `unanswered`.
   */
  tryOperation(call: TryOperation): Effect.Effect<TriedOperation, Unavailable>
  /**
   * Has a worker of the tenant read the card of an agent elsewhere, as a test call is made: one that takes it up in time,
   * or `unanswered`.
   */
  readCard(call: ReadCard): Effect.Effect<ReadCardResult, Unavailable>
  /** Whether the run's workflow is still going. One Temporal does not know is not. */
  isOpen(runId: RunId, tenant: TenantId): Effect.Effect<boolean, Unavailable>
  /** Whether the run is this tenant's: its workflow is on that tenant's queue. One Temporal does not know is nobody's. */
  isRunOf(runId: RunId, tenant: TenantId): Effect.Effect<boolean, Unavailable>
  /** The tenant's runs whose workflow is going. Temporal's list may lag a second or so behind. */
  openRuns(tenant: TenantId): Effect.Effect<ReadonlyArray<RunId>, Unavailable>
  /**
   * Whether something waits in Temporal for a worker of this tenant: a run that began, by a schedule too, an answer to
   * one, a wait that is over. What came within the last five seconds or so may be missing.
   */
  hasWaitingWork(tenant: TenantId): Effect.Effect<boolean, Unavailable>
  /**
   * Makes the schedules match the jobs (create or update; schedules of removed jobs are deleted). Never changes a
   * paused/running state. `jobs` are always those of every tenant; `tenant` is the one whose change it was, when only
   * its schedules need looking at. What could not be set does not stop the rest: `SchedulesNotSet` says whose it was,
   * and `Unavailable` that nothing was.
   */
  syncSchedules(
    jobs: readonly ScheduledJob[],
    tenant?: TenantId
  ): Effect.Effect<void, Unavailable | SchedulesNotSet>
  scheduleStates(
    jobIds: readonly JobId[],
    tenant: TenantId
  ): Effect.Effect<Record<string, ScheduleState>, Unavailable>
  setSchedulePaused(jobId: JobId, tenant: TenantId, paused: boolean, note: string): Effect.Effect<void, Unavailable>
  deliverApproval(
    runId: RunId,
    decision: { approvalId: ApprovalId; approved: boolean; approver: string; tenant: TenantId }
  ): Effect.Effect<void, Unavailable>
  /** A person's answer to the question a conversation is waiting on, named by its step. */
  deliverMessage(
    runId: RunId,
    tenant: TenantId,
    message: { step: number; text: string; by: string }
  ): Effect.Effect<void, Unavailable>
  /** Tells a run that waits for its turn that it has it. */
  deliverTurn(runId: RunId, tenant: TenantId): Effect.Effect<void, Unavailable>
  kill(runId: RunId, tenant: TenantId): Effect.Effect<void, Unavailable>
}
