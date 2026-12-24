import { type Run, RunSchema, type TenantId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { RunController } from "../domain/controller"
import { Conflict, Forbidden, type Unavailable } from "../domain/errors"
import type { Job } from "../domain/jobs"
import { jobOfRun } from "../domain/run-ids"
import type { Scopes } from "../domain/scopes"
import { ConcurrentRunsSchema, isLimited, MAX_QUEUED, type TurnLimits } from "../domain/turns"
import type { DefinitionStore, RunStore, VersionStore } from "../store/store"
import { JobsTag, parse, ScopesTag, store } from "./core"
import type { EventHandler } from "./outbox"
import { requireRunOf } from "./own-run"

// Limits on the runs at work (docs/jobs.md, "How many runs at once"). A run asks for its turn with its first report;
// the store counts and grants under a lock of the tenant. A place that comes free goes to the run that has waited
// longest: when a report says a run ended or waits for a person, and at the latest at the next sweep.

/** What a run of this job is held to: its tenant's limit now, and the job's own. */
export const limitsOf = (scopes: Scopes, tenant: TenantId, job?: Pick<Job, "concurrentRuns">): TurnLimits => ({
  tenant: scopes.tenants[tenant]?.concurrentRuns,
  job: job?.concurrentRuns
})

const JobLimit = Schema.Struct({ concurrentRuns: Schema.optional(ConcurrentRunsSchema) })

/**
 * The limit of the job a run is of, in the version it was started from: that is the one a manager admitted. Of a run
 * that names no version, the job as it is now.
 */
const jobLimitOf = Effect.fnUntraced(function*(run: Run) {
  const id = jobOfRun(run.id)
  if (id === undefined) return undefined
  const hash = run.summary.job
  const kept = typeof hash === "string"
    ? yield* store((s: VersionStore) => s.getVersion(run.tenant, "job", hash))
    : undefined
  const job: unknown = kept?.content ?? (yield* JobsTag).find((j) => j.id === id) ??
    (yield* store((s: DefinitionStore) => s.getJobDefinition(id)))?.job
  // A job whose limit cannot be read is not one without a limit.
  return job === undefined ? undefined : (yield* parse(JobLimit, job)).concurrentRuns
})

/** A run's first report, by which it asks whether it may start. `scope`: the credential's tenant. */
export const takeTurn = Effect.fn("api.takeTurn")(function*(scope: string | undefined, body: unknown) {
  const run = yield* parse(RunSchema, body)
  yield* requireRunOf(scope, run)
  const first: Run = { ...run, status: "running" }
  const limits: TurnLimits = { ...limitsOf(yield* ScopesTag, run.tenant), job: yield* jobLimitOf(run) }
  // A member is part of its lead's run. Without a limit there is nothing to count.
  if (run.parent !== undefined || !isLimited(limits)) {
    yield* store((s: RunStore) => s.upsertRun(first))
    return { granted: true }
  }
  const answer = yield* store((s: RunStore) => s.askTurn(first, limits))
  if (answer === "refused") return yield* Effect.fail(new Forbidden())
  return { granted: answer === "granted" }
})

/** Gives a tenant's free places to its runs that wait. */
export const grantTurns = Effect.fn("api.grantTurns")(function*(tenant: TenantId) {
  const max = limitsOf(yield* ScopesTag, tenant).tenant
  yield* store((s: RunStore) => s.grantTurns(tenant, max))
})

/** The same for every tenant with runs that wait: a place may have come free with nobody to say so. */
export const sweepTurns = Effect.gen(function*() {
  yield* Effect.forEach(
    yield* store((s: RunStore) => s.listWaitingTenants()),
    (tenant) => grantTurns(tenant).pipe(Effect.catch((e) => Effect.logWarning(`turns of ${tenant} not given`, e))),
    { discard: true }
  )
})

/** Tells a run that it has its turn. One whose workflow is over needs it no longer. */
export const turnHandler = (controller: RunController): EventHandler => ({
  name: "turn",
  handle: (e) =>
    e._tag !== "TurnGranted" ? Effect.void : controller.deliverTurn(e.runId, e.tenant).pipe(
      Effect.catch((failed) =>
        Effect.flatMap(controller.isOpen(e.runId, e.tenant), (open) => open ? Effect.fail(failed) : Effect.void)
      )
    )
})

/** Whether so many of a tenant's runs wait already that no more are taken in. Only where a limit makes them wait. */
export const isQueueFull = (
  runs: RunStore,
  tenant: TenantId,
  limits: TurnLimits
): Effect.Effect<boolean, Unavailable> =>
  isLimited(limits) ? Effect.map(runs.countQueuedRuns(tenant), (n) => n >= MAX_QUEUED) : Effect.succeed(false)

export const QUEUE_FULL = "too many runs are waiting for their turn"

/** Before a person starts a run: whether there is room for one more to wait. Gives what the run will be held to. */
export const requireRoom = Effect.fnUntraced(function*(tenant: TenantId, job?: Pick<Job, "concurrentRuns">) {
  const limits = limitsOf(yield* ScopesTag, tenant, job)
  if (yield* store((s) => isQueueFull(s, tenant, limits))) {
    return yield* Effect.fail(new Conflict({ reason: QUEUE_FULL }))
  }
  return limits
})
