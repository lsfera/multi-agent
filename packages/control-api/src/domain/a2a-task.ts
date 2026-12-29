import type { Run } from "./types"

// What an A2A task says of its run. One place, in plain values: the memory store applies it, and PostgreSQL states the
// same rule in SQL (`listA2aTasks`), which the store contract test holds to it on both.

export type TaskState = "working" | "completed" | "canceled" | "rejected" | "failed"

export const taskState = (run: Pick<Run, "status" | "outcome">): TaskState =>
  run.status === "cancelled" || run.outcome === "cancelled"
    ? "canceled"
    : run.outcome === "rejected" || run.outcome === "denied"
    ? "rejected"
    : run.status === "succeeded"
    ? "completed"
    : run.status === "failed"
    ? "failed"
    : "working"

/**
 * Since when a task has stood as it does: from its run's end, else from its start. In milliseconds, which is what the
 * protocol's answer and a page's cursor say, so tasks are ordered and compared by that and no finer.
 */
export const statusTime = (startedAt: string, endedAt: string | undefined): string =>
  new Date(endedAt ?? startedAt).toISOString()
