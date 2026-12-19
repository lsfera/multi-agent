import { NativeConnection, Worker } from "@temporalio/worker"
import { Data, Duration, Effect, type Layer, type Scope } from "effect"
import { readFileSync } from "node:fs"
import { createRuntimeActivities } from "./activities"
import type { RuntimeServices } from "./services"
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
  readonly address?: string
  /** How long a stopping worker lets calls under way finish. Without it they are cancelled at once and retried. */
  readonly drainTime?: Duration.Input
  /** Told when the worker starts polling its queue (true) and when it stops (false): what a readiness probe reports. */
  readonly onPolling?: (polling: boolean) => void
  /**
   * A file of the workflow's code, built ahead by `bundleWorkflowCode` (the image build). Without it the worker bundles
   * the workflow from its source at start, which needs the source and the build tools in the image.
   */
  readonly workflowBundle?: string
}

const start = <A>(stage: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new WorkerStartFailed({ stage, cause }) })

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
    const connection = yield* Effect.acquireRelease(
      start("connect", () => NativeConnection.connect({ address: o.address ?? "localhost:7233" })),
      (c) => Effect.promise(() => c.close().catch(() => {}))
    )
    const worker = yield* start(
      "worker",
      () =>
        Worker.create({
          connection,
          taskQueue: o.taskQueue,
          ...(o.workflowBundle === undefined
            ? { workflowsPath }
            : { workflowBundle: { code: readFileSync(o.workflowBundle, "utf8") } }),
          activities: rt.activities,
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
    yield* Effect.logInfo(`agent worker polling task queue ${o.taskQueue}`)
    return yield* Effect.tryPromise({ try: () => running, catch: (cause) => new WorkerCrashed({ cause }) }).pipe(
      Effect.flatMap(() => Effect.never)
    )
  })
