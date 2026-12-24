import type { JobId, RunId } from "@agent-platform/contracts"
import { createHash } from "node:crypto"
import { runId } from "./ids"

// The ids of a job's runs, made and read back in one place. An id says which job the run is of, and a job is one
// tenant's: that is how a report of a run is held to the tenant whose run it is (`ingestRun`).

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32)

/** Started by hand. `unique` is a random UUID, here and for a test. */
export const manualRunId = (job: JobId, unique: string) => runId(`run-${job}-${unique}`)
/** A manager's test of a release. */
export const testRunId = (job: JobId, unique: string) => runId(`test-${job}-${unique}`)
/** Event id to run id: stable, and safe as a workflow id whatever the caller sent. */
export const hookRunId = (job: string, eventId: string) => runId(`hook-${job}-${digestOf(eventId)}`)
/** `call`: whatever tells one call from another, the caller and its message id among them. */
export const a2aRunId = (job: JobId, call: string) => runId(`a2a-${job}-${digestOf(call)}`)

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
const DIGEST = "[0-9a-f]{32}"
// A schedule's runs are named by Temporal: the schedule's own workflow id (`schedulePrefix`), then the time.
const TIME = "\\d{4}-\\d{2}-\\d{2}T[0-9:.]+Z"
const OF_A_JOB = new RegExp(
  `^(?:(?:run|test)-(.+)-${UUID}|(?:hook|a2a)-(.+)-${DIGEST}|(?:@[a-z][a-z0-9-]*\\.)?job-(.+)-${TIME})$`
)
/** A member of a team: its lead's run, the step that asked, and its place among those asked. */
const MEMBER = /(?:\.\d+\.\d+)+$/

/** The job a run's id names, for a member of a team its lead's. None for a run of no job (a trial, a kept test). */
export const jobOfRun = (id: string): string | undefined => {
  const [, byPerson, byCall, bySchedule] = OF_A_JOB.exec(id.replace(MEMBER, "")) ?? []
  return byPerson ?? byCall ?? bySchedule
}
