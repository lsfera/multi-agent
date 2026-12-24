import { NativeConnection, Worker } from "@temporalio/worker"
import { Config, Data, Duration, Effect, type Layer, type Scope } from "effect"
import { readFileSync } from "node:fs"
import { createRuntimeActivities } from "./activities"
import { tenantNamespace, tenantQueue } from "./queues"
import type { RuntimeServices } from "./services"
import {
  connectionTo,
  openTemporal,
  type ReadCredential,
  renewal,
  type TemporalAccess,
  temporalAccess
} from "./temporal-access"
import { workflowsPath } from "./workflows-path"

/** The worker could not start (layers did not build, no connection, or the workflow bundle failed). */
export class WorkerStartFailed
  extends Data.TaggedError("WorkerStartFailed")<{ readonly stage: string; readonly cause: unknown }>
{}
export class WorkerCrashed extends Data.TaggedError("WorkerCrashed")<{ readonly cause: unknown }> {}

export interface WorkerOptions<E> {
  /** The use case's services (registry, policy, brain, reporter). A layer that fails to build fails startup. */
  readonly layer: Layer.Layer<RuntimeServices, E>
  readonly taskQueue: string
  /** How to reach Temporal; a development server on this machine when absent. */
  readonly temporal?: TemporalAccess
  /** The Temporal namespace the runs are in (`tenantNamespace`); `default` when absent. */
  readonly namespace?: string
  /** How long a stopping worker lets calls under way finish. Without it they are cancelled at once and retried. */
  readonly drainTime?: Duration.Input
  /** How many steps (model and tool calls, reports) it carries out at once; 100, Temporal's default, when absent. */
  readonly steps?: number
  /** Told when the worker starts polling its queue (true) and when it stops (false): what a readiness probe reports. */
  readonly onPolling?: (polling: boolean) => void
  /**
   * Told, every `temporal.check`, whether Temporal still answers this worker about its namespace. A worker whose
   * credential has run out goes on polling without a word and gets nothing, so it has to ask.
   */
  readonly onAccess?: (answered: boolean) => void
  /**
   * A file of the workflow's code, built ahead by `bundleWorkflowCode` (the image build). Without it the worker bundles
   * the workflow from its source at start, which needs the source and the build tools in the image.
   */
  readonly workflowBundle?: string
}

const start = <A>(stage: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new WorkerStartFailed({ stage, cause }) })

/**
 * Where a tenant's worker finds its work, from the settings the control API reads too: those of `temporalAccess`,
 * TASK_QUEUE (agent-runs) and TEMPORAL_NAMESPACE (default). Both sides must be given the same ones, or runs are started
 * where no worker looks. `credential` opens the tenant's namespace, and no other.
 */
export const workOf = (tenant: string, credential: ReadCredential = Effect.succeedNone) =>
  Effect.gen(function*() {
    const temporal = yield* temporalAccess(credential)
    const queueBase = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"))
    const pattern = yield* Config.String("TEMPORAL_NAMESPACE").pipe(Config.withDefault("default"))
    const namespace = yield* Effect.try({
      try: () => tenantNamespace(pattern, tenant),
      catch: (cause) => new WorkerStartFailed({ stage: "namespace", cause })
    })
    return { temporal, taskQueue: tenantQueue(queueBase, tenant), namespace }
  })

const ASK_TIMEOUT_MS = 10_000

/** While the worker works: its credential renewed when it was replaced, and Temporal asked whether it is still let in. */
const keepAccess = (
  connection: NativeConnection,
  namespace: string,
  renew: Effect.Effect<void>,
  onAccess: (answered: boolean) => void
) => {
  let refused = false
  const ask = Effect.tryPromise(() =>
    connection.withDeadline(
      Date.now() + ASK_TIMEOUT_MS,
      () => connection.workflowService.describeNamespace({ namespace })
    )
  )
  return renew.pipe(
    Effect.andThen(ask),
    Effect.matchEffect({
      onSuccess: () => {
        onAccess(true)
        if (!refused) return Effect.void
        refused = false
        return Effect.logInfo(`Temporal answers for namespace ${namespace} again`)
      },
      onFailure: (e) => {
        onAccess(false)
        if (refused) return Effect.void
        refused = true
        return Effect.logWarning(
          `Temporal does not answer for namespace ${namespace}: this worker gets no work`,
          e.cause
        )
      }
    })
  )
}

/**
 * Runs a Temporal worker for the generic agent workflow until the surrounding fiber is interrupted.
 * Everything is a scoped resource: on interruption (SIGTERM) the worker stops polling and ends its in-flight
 * activities (see drainTime), then the runtime layers are released, then the connection closes. It only returns if
 * the worker itself fails.
 */
export const runWorker = <E>(
  o: WorkerOptions<E>
): Effect.Effect<never, WorkerStartFailed | WorkerCrashed, Scope.Scope> =>
  Effect.gen(function*() {
    const rt = yield* Effect.acquireRelease(
      Effect.sync(() => createRuntimeActivities(o.layer)),
      (r) => Effect.promise(() => r.dispose().catch(() => {}))
    )
    yield* start("services", () => rt.ready) // bad policy or config fails here, before we poll for work
    const access = o.temporal ?? openTemporal()
    const namespace = o.namespace ?? "default"
    const made = yield* connectionTo(access).pipe(
      Effect.mapError((cause) => new WorkerStartFailed({ stage: "connect", cause }))
    )
    const connection = yield* Effect.acquireRelease(
      start("connect", () => NativeConnection.connect(made)),
      (c) => Effect.promise(() => c.close().catch(() => {}))
    )
    const worker = yield* start(
      "worker",
      () =>
        Worker.create({
          connection,
          namespace,
          taskQueue: o.taskQueue,
          ...(o.workflowBundle === undefined
            ? { workflowsPath }
            : { workflowBundle: { code: readFileSync(o.workflowBundle, "utf8") } }),
          activities: rt.activities,
          ...(o.steps === undefined ? {} : { maxConcurrentActivityTaskExecutions: o.steps }),
          ...(o.drainTime === undefined ? {} : { shutdownGraceTime: Duration.toMillis(o.drainTime) })
        })
    )
    const running = worker.run()
    o.onPolling?.(true)
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        o.onPolling?.(false) // not ready first: it drains for as long as its calls take
        worker.shutdown()
        await running.catch(() => undefined)
      })
    )
    yield* Effect.logInfo(`agent worker polling task queue ${o.taskQueue} in namespace ${namespace}`)
    const renew = renewal(access, made, (credential) => connection.setApiKey(credential))
    yield* Effect.sleep(access.check).pipe(
      Effect.andThen(keepAccess(connection, namespace, renew, o.onAccess ?? (() => {}))),
      Effect.forever,
      Effect.forkScoped
    )
    return yield* Effect.tryPromise({ try: () => running, catch: (cause) => new WorkerCrashed({ cause }) }).pipe(
      Effect.flatMap(() => Effect.never)
    )
  })
