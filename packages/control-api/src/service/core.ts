import { Cedar } from "@agent-platform/cedar"
import type { TenantId } from "@agent-platform/contracts"
import { Cache, Context, type Duration, Effect, Layer, Ref, Schema } from "effect"
import { type DataSourceCatalog, noDataSources } from "../catalog/data-sources"
import { noPacks, type PackCatalog } from "../catalog/packs"
import { noPeers, type PeerCatalog } from "../catalog/peers"
import { noPlugins, type PluginCatalog } from "../catalog/plugins"
import { noSkills, type SkillCatalog } from "../catalog/skills"
import type { Authenticator } from "../domain/auth"
import { type ConsoleAction, isAllowed, type ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import type { RunController } from "../domain/controller"
import { BadRequest, Conflict, Forbidden, type Unavailable } from "../domain/errors"
import type { Job } from "../domain/jobs"
import { awayWords, isAtWork } from "../domain/moves"
import { noScopes, type Scopes } from "../domain/scopes"
import type { AllStats, AllStatsQuery, Stats, StatsQuery } from "../domain/stats"
import { isLimited, type TurnLimits } from "../domain/turns"
import type { Approval, Run, User } from "../domain/types"
import type { Version } from "../domain/versions"
import type { LockStore, MoveStore, RunStore, Store, VersionStore } from "../store/store"

/** As long as anything a person types in a chat. */
export const MAX_MESSAGE = 4000

// Services are tags; programs below are pure descriptions. The HTTP edge (app.ts) runs them.
export class StoreTag extends Context.Service<StoreTag, Store>()("api/Store") {}
export class AuthTag extends Context.Service<AuthTag, Authenticator>()("api/Auth") {}
export class ControllerTag extends Context.Service<ControllerTag, RunController>()("api/Controller") {}
export class JobsTag extends Context.Service<JobsTag, readonly Job[]>()("api/Jobs") {}
export class ScopesTag extends Context.Service<ScopesTag, Scopes>()("api/Scopes") {}
export class PluginsTag extends Context.Service<PluginsTag, PluginCatalog>()("api/Plugins") {}
export class SkillsTag extends Context.Service<SkillsTag, SkillCatalog>()("api/Skills") {}
export class PeersTag extends Context.Service<PeersTag, PeerCatalog>()("api/Peers") {}
export class PacksTag extends Context.Service<PacksTag, PackCatalog>()("api/Packs") {}
export class DataSourcesTag extends Context.Service<DataSourcesTag, DataSourceCatalog>()("api/DataSources") {}
/**
 * One schedule reconcile at a time, so the last to run has read the latest state. `owed` holds the tenants whose
 * schedules may not match what is admitted, until a check has made them. `changed` holds what was made to match since
 * the last round of `retrySchedules`, and in the round before it: it is looked at once more. That is the tenants that
 * changed, or every tenant after the check at start. Per process; the reconcile itself is locked across instances
 * (`Store.withLock`).
 */
export class SchedulesTag extends Context.Service<SchedulesTag, {
  readonly owed: Ref.Ref<ReadonlySet<TenantId>>
  readonly changed: Ref.Ref<Changed>
}>()("api/Schedules") {}
interface Changed {
  readonly now: ToLookAt
  readonly before: ToLookAt
}
/** Some tenants, or every one of them, which one pass does. */
type ToLookAt = ReadonlySet<TenantId> | "every"
/**
 * How long a person's pause or resume waits for its turn (the lock `schedules`): one that was told it failed must not
 * find it made later, by a request that was still waiting. The change itself, once its turn has come, is not counted:
 * the controller bounds it. Both together are shorter than a gateway waits for an answer.
 */
export const PauseWaitLimit = Context.Reference<Duration.Input>("api/PauseWaitLimit", {
  defaultValue: () => "20 seconds"
})
/** A dashboard's numbers, each answer kept for some seconds: however many people look, they are counted once. */
export class StatsTag extends Context.Service<StatsTag, {
  readonly read: (q: StatsQuery) => Effect.Effect<Stats, Unavailable>
  readonly readAll: (q: AllStatsQuery) => Effect.Effect<AllStats, Unavailable>
}>()("api/Stats") {}
const kept = <Q, A>(read: (q: Q) => Effect.Effect<A, Unavailable>) =>
  Effect.map(
    Cache.makeWith((key: string) => read(JSON.parse(key) as Q), {
      capacity: 200,
      timeToLive: (exit) => exit._tag === "Success" ? "5 seconds" : 0
    }),
    (answers) => (q: Q) => Cache.get(answers, JSON.stringify(q))
  )
const statsKept = (store: Store) => Effect.all({ read: kept(store.readStats), readAll: kept(store.readAllStats) })
export type ApiServices =
  | StoreTag
  | StatsTag
  | AuthTag
  | ControllerTag
  | JobsTag
  | ScopesTag
  | PluginsTag
  | DataSourcesTag
  | SkillsTag
  | PeersTag
  | PacksTag
  | SchedulesTag
  | Cedar

export const apiLayer = <E>(
  d: {
    store: Store
    auth: Authenticator
    controller: RunController
    jobs?: readonly Job[]
    scopes?: Scopes
    plugins?: PluginCatalog
    dataSources?: DataSourceCatalog
    skills?: SkillCatalog
    peers?: PeerCatalog
    packs?: PackCatalog
    /** For a test: how long a pause waits for its turn (`PauseWaitLimit`). */
    pauseWaitLimit?: Duration.Input
    cedar: Layer.Layer<Cedar, E>
  }
) =>
  Layer.mergeAll(
    d.pauseWaitLimit === undefined ? Layer.empty : Layer.succeed(PauseWaitLimit, d.pauseWaitLimit),
    Layer.succeed(StoreTag, d.store),
    Layer.effect(StatsTag, statsKept(d.store)),
    Layer.succeed(AuthTag, d.auth),
    Layer.succeed(ControllerTag, d.controller),
    Layer.succeed(JobsTag, d.jobs ?? []),
    Layer.succeed(ScopesTag, d.scopes ?? noScopes),
    Layer.succeed(PluginsTag, d.plugins ?? noPlugins),
    Layer.succeed(DataSourcesTag, d.dataSources ?? noDataSources),
    Layer.succeed(SkillsTag, d.skills ?? noSkills),
    Layer.succeed(PeersTag, d.peers ?? noPeers),
    Layer.succeed(PacksTag, d.packs ?? noPacks),
    Layer.effect(
      SchedulesTag,
      Effect.all({
        owed: Ref.make<ReadonlySet<TenantId>>(new Set()),
        changed: Ref.make<Changed>({ now: new Set(), before: new Set() })
      })
    ),
    d.cedar
  )

/** Runs a store call; the port is Effect-native, so failures are already typed as Unavailable. */
export const store = <A>(f: (s: Store) => Effect.Effect<A, Unavailable>) => Effect.flatMap(StoreTag, f)

export const authenticate = (header: string | undefined) =>
  Effect.flatMap(AuthTag, (a) => a.authenticate(header)).pipe(
    Effect.tap((u) => Effect.annotateCurrentSpan({ userId: u.id, tenant: u.tenant }))
  )

type Asked = Parameters<typeof isAllowed>[2]
/** Cedar check. A Cedar error is a denial (fail closed), never a pass. */
export const allowed = (user: User, action: ConsoleAction, resource: Asked, ctx?: Record<string, boolean>) =>
  isAllowed(user, action, resource, ctx).pipe(
    // Fail closed, but never silently: a broken policy must be visible, not look like "everyone is forbidden".
    Effect.tapError((e) =>
      Effect.logWarning("cedar evaluation failed, denying").pipe(
        Effect.annotateLogs({
          action,
          userId: user.id,
          tenant: user.tenant,
          resource: `${resource.type}::${resource.id}`,
          cause: String(e)
        })
      )
    ),
    Effect.orElseSucceed(() => false)
  )
/** An enforcement decision, so it is logged: every refusal, and every allowed action that is not a read. */
export const require_ = (user: User, action: ConsoleAction, resource: Asked, ctx?: Record<string, boolean>) =>
  allowed(user, action, resource, ctx).pipe(
    Effect.tap((ok) => {
      const log = ok && action.endsWith("/read") ? Effect.logDebug("authorization") : Effect.logInfo("authorization")
      return log.pipe(Effect.annotateLogs({
        userId: user.id,
        tenant: user.tenant,
        action,
        resource: `${resource.type}::${resource.id}`,
        decision: ok ? "allow" : "deny"
      }))
    }),
    Effect.filterOrFail((ok) => ok, () => new Forbidden())
  )

/**
 * Refuses to start or change anything for a tenant that is being moved to another installation, or has been. While it is
 * moved its runs under way finish, so what one of them needs of a person is still done (`forRun`).
 */
export const requireAtWork = (tenant: TenantId, forRun = false) =>
  Effect.flatMap(
    store((s: MoveStore) => s.getMove(tenant)),
    (move) =>
      move === undefined || isAtWork(move) || (forRun && move.state === "paused")
        ? Effect.void
        : Effect.fail(new Conflict({ reason: awayWords(move) }))
  )

/**
 * One change of what a tenant has at a time, by hand or of a whole pack, so that what a change was checked against is
 * still so when it is written. Nothing inside may take another lock (the schedules are reconciled after it): each lock
 * holds a connection, and holders waiting for one another's would wait for ever.
 */
export const oneAtATime = <A, E, R>(change: Effect.Effect<A, E, R>, { tenant }: { tenant: TenantId }) =>
  Effect.gen(function*() {
    const locks: LockStore = yield* StoreTag
    return yield* locks.withLock(`definitions:${tenant}`, change)
  })

/**
 * Keeps a run that was just started, before a worker has reported it: it can be seen at once, stopped, and found by the
 * sweep of lost runs, also when no worker is there to take it up. A report that came first stays. Where a limit may make
 * it wait, it has not begun until it has its turn, and so takes no place before a worker has it.
 */
export const startedRun = (
  run: Pick<Run, "id" | "tenant" | "agentId" | "requester" | "startedAt" | "trial">,
  limits: TurnLimits
): Run => ({ ...run, status: isLimited(limits) ? "queued" : "running", summary: {} })
export const keepStarted = (...started: Parameters<typeof startedRun>) =>
  store((s: RunStore) => s.insertRunIfAbsent(startedRun(...started)))

/** Keeps a version. Do this before anything points at it, so no reference is ever to content that was not kept. */
export const keepVersion = (tenant: TenantId, by: string, v: Version) =>
  Effect.flatMap(
    nowIso,
    (createdAt) => store((s: VersionStore) => s.insertVersion({ ...v, tenant, createdBy: by, createdAt }))
  )

export const approvalRef = (a: Approval): ResourceRef => ({
  type: "Approval",
  id: a.id,
  tenant: a.tenant,
  requester: a.requester,
  amount: a.amount
})
export const settingsRef = (u: User): ResourceRef => ({ type: "Settings", id: u.tenant, tenant: u.tenant })

export const filterAllowed = <T>(items: readonly T[], check: (t: T) => Effect.Effect<boolean, never, Cedar>) =>
  Effect.filter(items, check, { concurrency: 1 })

export const parse = <S extends Schema.Decoder<unknown>>(
  schema: S,
  body: unknown
): Effect.Effect<S["Type"], BadRequest, S["DecodingServices"]> =>
  Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(() => new BadRequest({ reason: "invalid body" })))
