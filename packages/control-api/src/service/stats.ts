import {
  type DashboardNow,
  DashboardPeriodSchema,
  type InstallationNow,
  type RunEvent
} from "@agent-platform/contracts"
import { Clock, DateTime, Effect, Option, Schema } from "effect"
import { theInstallation } from "../domain/authz"
import { BadRequest } from "../domain/errors"
import { tenantId } from "../domain/ids"
import { machinesOf } from "../domain/installs"
import { LATE_MS } from "../domain/notices"
import { poolsOf } from "../domain/scopes"
import { boundsOf, goingOf, type StatsQuery, stepOf } from "../domain/stats"
import { sumUp } from "../domain/sums"
import type { User } from "../domain/types"
import type { ApprovalStore, ConfigStore, MoveStore, OutboxStore, RunStore, StatsStore } from "../store/store"
import { require_, ScopesTag, settingsRef, StatsTag, store } from "./core"

// A tenant's dashboard, and the installation's (docs/dashboards-plan.md). Everything is worked out of the runs when it is asked for, but for what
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

const timesOf = (q: Pick<DashboardQuery, "period" | "zone" | "trials">) =>
  Effect.gen(function*() {
    const period = yield* Schema.decodeUnknownEffect(DashboardPeriodSchema)(q.period ?? "24h").pipe(
      Effect.mapError(() => new BadRequest({ reason: `period is one of ${DashboardPeriodSchema.literals.join(", ")}` }))
    )
    const zone = DateTime.zoneMakeNamed(q.zone ?? "UTC")
    if (Option.isNone(zone)) return yield* Effect.fail(new BadRequest({ reason: "zone is not a time zone" }))
    const bounds = boundsOf(period, zone.value, yield* Clock.currentTimeMillis)
    return {
      period,
      query: { bounds, trials: q.trials === "yes" },
      /** The answer, as the console reads it: each slot with when it began. */
      shown: <S extends object, R extends { readonly slots: ReadonlyArray<S> }>({ slots, ...rest }: R) => ({
        period,
        step: stepOf(period),
        ...rest,
        slots: slots.map((s, i) => ({ ...s, at: bounds[i]! }))
      })
    }
  })

export const getDashboard = Effect.fn("api.getDashboard")(function*(user: User, asked: DashboardQuery) {
  yield* require_(user, "dashboard/read", settingsRef(user))
  const { query, shown } = yield* timesOf(asked)
  const of: StatsQuery = {
    tenant: user.tenant,
    ...query,
    ...(asked.job === undefined ? {} : { job: asked.job }),
    ...(asked.agent === undefined ? {} : { agent: asked.agent })
  }
  return shown(yield* (yield* StatsTag).read(of))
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

// ---- The installation's: for whoever runs the platform. The names of tenants and numbers, nothing else. ----

const nothingRan = { ends: {}, inputTokens: 0, outputTokens: 0 }

export const getInstallation = Effect.fn("api.getInstallation")(function*(
  user: User,
  asked: Pick<DashboardQuery, "period" | "zone" | "trials">
) {
  yield* require_(user, "installation/read", theInstallation)
  const { query, shown } = yield* timesOf(asked)
  const { tenants, ...all } = yield* (yield* StatsTag).readAll(query)
  const busy = new Set(tenants.map((t) => t.id))
  // One that ran nothing is worth seeing too.
  const idle = Object.keys((yield* ScopesTag).tenants).filter((id) => !busy.has(id)).sort()
  return { ...shown(all), tenants: [...tenants, ...idle.map((id) => ({ id, ...nothingRan }))] }
})

export const getInstallationNow = Effect.fn("api.getInstallationNow")(function*(user: User) {
  yield* require_(user, "installation/read", theInstallation)
  const scopes = yield* ScopesTag
  const channels = Object.entries(scopes.tenants).flatMap(([id, t]) =>
    t.approvalsChannel === undefined ? [] : [tenantId(id)]
  )
  const { atWork, hosts, moves, runs, undelivered, untold } = yield* Effect.all(
    {
      runs: store((s: RunStore) => s.listUnendedRuns()),
      atWork: store((s: RunStore) => s.countRunsAtWork()),
      hosts: store((s: ConfigStore) => s.listToolHosts()),
      moves: store((s: MoveStore) => s.listMoves()),
      undelivered: store((s: OutboxStore) => s.countParkedEvents()),
      untold: store((s: ApprovalStore) => s.countUntoldApprovals(channels, LATE_MS))
    },
    { concurrency: 2 }
  )
  const nowMs = yield* Clock.currentTimeMillis
  const pools = [...poolsOf(scopes)]
  const members = new Map<string, number>(atWork)
  const ids = new Set([...Object.keys(scopes.tenants), ...runs.map((r) => r.tenant)])
  return {
    total: goingOf(runs, []),
    tenants: [...ids].sort().map((id) => {
      const limit = scopes.tenants[id]?.concurrentRuns
      const pool = pools.find(([, of]) => of.includes(id))?.[0]
      return {
        id,
        ...goingOf(runs.filter((r) => r.tenant === id), []),
        ...(limit === undefined ? {} : { limit }),
        ...(pool === undefined ? {} : { pool })
      }
    }),
    pools: pools.map(([id, of]) => {
      const busiest = of.map((t) => ({ id: t, atWork: members.get(t) ?? 0 })).reduce((a, b) =>
        b.atWork > a.atWork ? b : a
      )
      return { id, tenants: of.length, ...(busiest.atWork === 0 ? {} : { busiest }) }
    }).sort((a, b) => a.id < b.id ? -1 : 1),
    machines: machinesOf(hosts).map(({ unheardMs, ...m }) => ({
      ...m,
      heardAt: new Date(nowMs - unheardMs).toISOString()
    })),
    // Once what it left is erased there is nothing more to do about a tenant that has moved.
    moves: moves.filter((m) => m.erasedAt === undefined).map((m) => ({ id: m.tenant, state: m.state, since: m.since })),
    undelivered,
    ...(untold.length === 0
      ? {}
      : {
        channels: untold.map((u) => ({ id: u.tenant, untold: u.untold, since: u.since })).sort((a, b) =>
          a.id < b.id ? -1 : 1
        )
      })
  } satisfies InstallationNow
})
