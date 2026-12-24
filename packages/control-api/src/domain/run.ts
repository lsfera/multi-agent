import type { Run } from "./types"

// How a run's record moves. One place, in plain values: the memory store applies it, and PostgreSQL states the same
// rule in SQL (`upsertRun`), which `test/run-report-cases.ts` holds to it on both.

/** A run has ended: nothing but the same last report again changes it. */
export const ENDED_STATUSES: ReadonlyArray<Run["status"]> = ["succeeded", "failed", "cancelled"]

export const isEnded = (status: Run["status"]) => ENDED_STATUSES.includes(status)

/**
 * Whether a report may be written over a run already known: same tenant, the run has not ended unless the report repeats
 * its end, and one that has begun is not made to wait for its turn again.
 */
export const reportFits = (known: Run, report: Run) =>
  known.tenant === report.tenant &&
  (!isEnded(known.status) || (known.status === report.status && known.outcome === report.outcome)) &&
  (report.status !== "queued" || known.status === "queued")

/**
 * The run after a report, or `undefined` when the report does not fit. Who asked, which agent, whose member it is and
 * whether it is a trial are fixed when the run is first reported; status, outcome, summary and start follow the report.
 */
export const applyReport = (known: Run | undefined, report: Run): Run | undefined => {
  if (known === undefined) return report
  if (!reportFits(known, report)) return undefined
  return {
    ...known,
    status: report.status,
    outcome: report.outcome,
    summary: report.summary,
    startedAt: report.startedAt
  }
}
