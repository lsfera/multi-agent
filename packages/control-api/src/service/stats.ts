import { type DashboardNow, DashboardPeriodSchema, type RunEvent } from "@agent-platform/contracts"
import { Clock, DateTime, Effect, Option, Schema } from "effect"
import { BadRequest } from "../domain/errors"
import { boundsOf, goingOf, type StatsQuery, stepOf } from "../domain/stats"
import { sumUp } from "../domain/sums"
import type { User } from "../domain/types"
import type { ApprovalStore, RunStore, StatsStore } from "../store/store"
import { require_, ScopesTag, settingsRef, StatsTag, store } from "./core"

// A tenant's dashboard (docs/dashboards-plan.md). Everything is worked out of the runs when it is asked for, but for what
// is only in a run's record, which is added up once the run has ended.

/**
 * Adds up the records of runs that have ended, the newest first: those that just did, and, after an upgrade or a move,
 * those of the past. Returns how many. A record that no longer reads, or whose sums the store refuses, is said in the log
 * and its run counted without it: left as it is, it would keep the runs before it from being counted.
 */
export const countEndedRuns = (limit = 500) =>
  Effect.gen(function*() {
    const ids = yield* store((s: StatsStore) => s.listUncounted(limit))
    // One record at a time: each may hold some megabytes.
    yield* Effect.forEach(ids, (id) => {
      const count = (events: ReadonlyArray<RunEvent>) => store((s: StatsStore) => s.countRun(id, sumUp(events)))
      return store((s: RunStore) => s.listRunEvents(id)).pipe(
        Effect.flatMap(count),
        Effect.catchIf(
          (e) => e.lasting === true,
          (e) =>
            Effect.andThen(
              Effect.logError(`the record of run ${id} cannot be counted: its tokens are left out`, e.cause),
              count([])
            )
        )
      )
    }, { discard: true })
    return ids.length
  })

/** What the console asks for, in the words of its address. */
export interface DashboardQuery {
  readonly period?: string | undefined
  /** An IANA time zone, whose days and months are meant. */
  readonly zone?: string | undefined
  readonly job?: string | undefined
  readonly agent?: string | undefined
  readonly trials?: string | undefined
}

const queryOf = (user: User, q: DashboardQuery, nowMs: number) =>
  Effect.gen(function*() {
    const period = yield* Schema.decodeUnknownEffect(DashboardPeriodSchema)(q.period ?? "24h").pipe(
      Effect.mapError(() => new BadRequest({ reason: `period is one of ${DashboardPeriodSchema.literals.join(", ")}` }))
    )
    const zone = DateTime.zoneMakeNamed(q.zone ?? "UTC")
    if (Option.isNone(zone)) return yield* Effect.fail(new BadRequest({ reason: "zone is not a time zone" }))
    const query: StatsQuery = {
      tenant: user.tenant,
      bounds: boundsOf(period, zone.value, nowMs),
      trials: q.trials === "yes",
      ...(q.job === undefined ? {} : { job: q.job }),
      ...(q.agent === undefined ? {} : { agent: q.agent })
    }
    return { period, query }
  })

export const getDashboard = Effect.fn("api.getDashboard")(function*(user: User, asked: DashboardQuery) {
  yield* require_(user, "dashboard/read", settingsRef(user))
  const { period, query } = yield* queryOf(user, asked, yield* Clock.currentTimeMillis)
  const { slots, ...rest } = yield* (yield* StatsTag).read(query)
  return {
    period,
    step: stepOf(period),
    ...rest,
    slots: slots.map((s, i) => ({ ...s, at: query.bounds[i]! }))
  }
})

export const getDashboardNow = Effect.fn("api.getDashboardNow")(function*(user: User) {
  yield* require_(user, "dashboard/read", settingsRef(user))
  const { approvals, runs } = yield* Effect.all(
    {
      runs: store((s: RunStore) => s.listUnendedRuns(user.tenant)),
      approvals: store((s: ApprovalStore) => s.listApprovals(user.tenant, "pending"))
    },
    { concurrency: "unbounded" }
  )
  const limit = (yield* ScopesTag).tenants[user.tenant]?.concurrentRuns
  return { ...goingOf(runs, approvals), ...(limit === undefined ? {} : { limit }) } satisfies DashboardNow
})
