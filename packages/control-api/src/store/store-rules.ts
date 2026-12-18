import type { Run } from "../domain/types"

/** A run has ended: nothing but the same last report again changes it. */
export const ENDED_STATUSES: ReadonlyArray<Run["status"]> = ["succeeded", "failed", "cancelled"]

/** Whether a report may be written over a run already known: same tenant, and the run has not ended unless the report repeats its end. */
export const reportFits = (known: Run, report: Run) =>
  known.tenant === report.tenant &&
  (!ENDED_STATUSES.includes(known.status) || (known.status === report.status && known.outcome === report.outcome))

/** Newest first, a run's id settling two that started together: the order of every page. Negative when a is newer. */
export const newestFirst = (a: { startedAt: string; id: string }, b: { startedAt: string; id: string }) =>
  b.startedAt.localeCompare(a.startedAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)
