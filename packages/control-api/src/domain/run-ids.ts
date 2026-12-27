import type { JobId, RunId } from "@agent-platform/contracts"
import { createHash } from "node:crypto"
import { runId } from "./ids"

// The ids of a job's runs, as they are made; the contracts read them back, for the console too. An id says which job the
// run is of, and a job is one tenant's: that is how a report of a run is held to the tenant whose run it is
// (`ingestRun`).
export { jobOfRun } from "@agent-platform/contracts"

const digestOf = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32)

/** Started by hand. `unique` is a random UUID, here and for a test. */
export const manualRunId = (job: JobId, unique: string) => runId(`run-${job}-${unique}`)
/** A manager's test of a release. */
export const testRunId = (job: JobId, unique: string) => runId(`test-${job}-${unique}`)
/** Event id to run id: stable, and safe as a workflow id whatever the caller sent. */
export const hookRunId = (job: string, eventId: string) => runId(`hook-${job}-${digestOf(eventId)}`)
/** `call`: whatever tells one call from another, the caller and its message id among them. */
export const a2aRunId = (job: JobId, call: string) => runId(`a2a-${job}-${digestOf(call)}`)
