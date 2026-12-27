/** Newest first, a run's id settling two that started together: the order of every page. Negative when a is newer. */
export const newestFirst = (a: { startedAt: string; id: string }, b: { startedAt: string; id: string }) =>
  b.startedAt.localeCompare(a.startedAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)

type Waiting = { id: string; askedAt?: string | undefined; waitMs?: number | undefined }
const asked = (a: Waiting) => a.askedAt === undefined ? -Infinity : Date.parse(a.askedAt)
const timeUp = (a: Waiting) => a.waitMs === undefined ? -Infinity : asked(a) + a.waitMs
const order = (a: number, b: number) => a < b ? -1 : a > b ? 1 : 0
/**
 * The approval whose time is up first. One of which that is not known comes before them, the longest waiting first: a
 * worker of before asked for it, and it may be up at any moment.
 */
export const soonestFirst = (a: Waiting, b: Waiting) =>
  order(timeUp(a), timeUp(b)) || order(asked(a), asked(b)) || (a.id < b.id ? -1 : 1)

/** How many approvals one answer lists: an inbox and what was decided lately, not a tenant's whole past. */
export const MAX_APPROVALS = 500
