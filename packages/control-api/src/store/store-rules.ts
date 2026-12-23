/** Newest first, a run's id settling two that started together: the order of every page. Negative when a is newer. */
export const newestFirst = (a: { startedAt: string; id: string }, b: { startedAt: string; id: string }) =>
  b.startedAt.localeCompare(a.startedAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)

/** How many approvals one answer lists: an inbox and what was decided lately, not a tenant's whole past. */
export const MAX_APPROVALS = 500
