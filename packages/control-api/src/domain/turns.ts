import type { RunId } from "@agent-platform/contracts"
import { Schema } from "effect"
import type { Run } from "./types"

// How many runs may be at work at once, for a tenant and for a job, and who goes next. One place, in plain values: both
// stores apply it, each under a lock of the tenant, so the limits hold for any number of API instances.
//
// At work is a run that is `running`. One that waits for a person uses nothing and has given its place up; when the
// person answers it goes on at once, so a limit can be passed for a moment. A team counts once, as its lead's run, and
// not while all its members at work wait for a person: the lead then only waits for them.

/** A limit as it is written, for a tenant (scopes.json) or in a job. */
export const ConcurrentRunsSchema = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))

/** Runs that may be at work at once. Left out: no limit. */
export interface TurnLimits {
  /** The tenant's, from scopes.json. */
  readonly tenant?: number | undefined
  /** The job's, in the version of it that the run was started from. */
  readonly job?: number | undefined
}

export const isLimited = (l: TurnLimits) => l.tenant !== undefined || l.job !== undefined

/** With this many of a tenant's runs waiting for their turn, no more are started by a call or a person. */
export const MAX_QUEUED = 1_000

const WAITS_FOR_A_PERSON: ReadonlyArray<Run["status"]> = ["waiting_approval", "waiting_input"]

/** Whether a run takes one of the places. `members`: of its team, those it has. PostgreSQL says the same in SQL. */
export const isAtWork = (run: Run, members: ReadonlyArray<Run>) =>
  run.status === "running" && run.parent === undefined &&
  !(members.some((m) => WAITS_FOR_A_PERSON.includes(m.status)) && !members.some((m) => m.status === "running"))

/** A run that has asked for its turn and waits. */
export interface Waiting {
  readonly id: RunId
  readonly job?: string | undefined
  readonly jobMax?: number | undefined
}

/**
 * Which of the waiting runs may start now. The oldest goes first (`waiting` is in that order); one whose job is full does
 * not hold up those behind it. `atWork`: how many runs each job has at work, those of no job under "".
 */
export const nextTurns = (
  atWork: ReadonlyMap<string, number>,
  waiting: ReadonlyArray<Waiting>,
  tenantMax: number | undefined
): ReadonlyArray<RunId> => {
  const counts = new Map(atWork)
  let total = [...counts.values()].reduce((sum, n) => sum + n, 0)
  const next: RunId[] = []
  for (const run of waiting) {
    if (tenantMax !== undefined && total >= tenantMax) break
    const job = run.job ?? ""
    const n = counts.get(job) ?? 0
    if (run.job !== undefined && run.jobMax !== undefined && n >= run.jobMax) continue
    counts.set(job, n + 1)
    total += 1
    next.push(run.id)
  }
  return next
}
