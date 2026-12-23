import { type RunInput } from "@agent-platform/arc-runtime"
import type { ApprovalId, JobId, Recording, RunId, TenantId } from "@agent-platform/contracts"
import type { Effect } from "effect"
import type { Unavailable } from "./errors"
import type { Job } from "./jobs"

export type RunRelease = NonNullable<RunInput["release"]>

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
  /** Whether the run's workflow is still going. One Temporal does not know is not. */
  isOpen(runId: RunId): Effect.Effect<boolean, Unavailable>
  /** Whether the run is this tenant's: its workflow is on that tenant's queue. One Temporal does not know is nobody's. */
  isRunOf(runId: RunId, tenant: TenantId): Effect.Effect<boolean, Unavailable>
  /** Makes the schedules match the jobs (create or update; schedules of removed jobs are deleted). Never changes a paused/running state. */
  syncSchedules(jobs: readonly ScheduledJob[]): Effect.Effect<void, Unavailable>
  scheduleStates(jobIds: readonly JobId[]): Effect.Effect<Record<string, ScheduleState>, Unavailable>
  setSchedulePaused(jobId: JobId, paused: boolean, note: string): Effect.Effect<void, Unavailable>
  deliverApproval(
    runId: RunId,
    decision: { approvalId: ApprovalId; approved: boolean; approver: string; tenant: TenantId }
  ): Effect.Effect<void, Unavailable>
  /** A person's answer to the question a conversation is waiting on, named by its step. */
  deliverMessage(runId: RunId, message: { step: number; text: string; by: string }): Effect.Effect<void, Unavailable>
  kill(runId: RunId): Effect.Effect<void, Unavailable>
}
