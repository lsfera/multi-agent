import { ApplicationFailure, Context } from "@temporalio/activity"
import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect"
import * as core from "./core"
import type { RuntimeServices } from "./services"
import type { Args, AuditRecord, RunUpdate, StepRecord } from "./types"

export const POLICY_VIOLATION = "PolicyViolation"

/** Maps a typed runtime error to the failure Temporal should record. Policy violations are never retried. */
function toTemporalError(e: unknown): Error {
  const tagged = e as { _tag?: string; message?: string }
  if (tagged?._tag === POLICY_VIOLATION) {
    return ApplicationFailure.nonRetryable(`policy does not allow this call`, POLICY_VIOLATION)
  }
  if (tagged?._tag === "InvalidArgs" || tagged?._tag === "RegistryError") {
    return ApplicationFailure.nonRetryable(tagged.message ?? tagged._tag, tagged._tag)
  }
  if (tagged?._tag === "BrainFailed" && (e as { retryable?: boolean }).retryable === false) {
    return ApplicationFailure.nonRetryable(
      `brain failed: ${String((e as { cause?: unknown }).cause)}`,
      "BrainFailedFatal"
    )
  }
  if (tagged?._tag === "InvalidRun") {
    return ApplicationFailure.nonRetryable(tagged.message ?? "invalid run", "InvalidRun")
  }
  return e instanceof Error ? e : new Error(`${tagged?._tag ?? "error"}: ${JSON.stringify(e)}`)
}

/**
 * The edge. This is the only place the Effect runtime runs for agent execution: each Temporal activity
 * runs one core program on a shared ManagedRuntime built from the Layers the use case supplies.
 * Workflow code stays plain TypeScript (deterministic) and never imports Effect.
 */
export function createRuntimeActivities<E>(layer: Layer.Layer<RuntimeServices, E>) {
  const runtime = ManagedRuntime.make(layer)
  const run = async <A, E>(program: Effect.Effect<A, E, RuntimeServices>): Promise<A> => {
    // Temporal cancels or times out an activity through this signal; passing it interrupts the fiber, so a
    // cancelled call does not keep running (a payment call, for example) after the activity is gone.
    const signal = (() => {
      try {
        return Context.current().cancellationSignal
      } catch {
        return undefined
      }
    })()
    const exit = await runtime.runPromiseExit(program, { signal })
    if (Exit.isSuccess(exit)) return exit.value
    throw toTemporalError(Cause.squash(exit.cause))
  }

  // Build the layers now, so a bad policy or config fails at startup instead of on the first activity.
  const ready = runtime.runPromise(Effect.void)

  return {
    ready,
    activities: {
      startRun: (input: unknown) => run(core.startRun(input)),
      nextStep: (ctx: { agentId: string; input: Args; step: number; history: StepRecord[] }) => run(core.nextStep(ctx)),
      checkPolicy: (r: Parameters<typeof core.checkPolicy>[0]) => run(core.checkPolicy(r)),
      requestApproval: (r: Parameters<typeof core.requestApproval>[0]) => run(core.requestApproval(r)),
      callTool: (r: Parameters<typeof core.callTool>[0]) => run(core.callTool(r)),
      describeTool: (r: Parameters<typeof core.describeTool>[0]) => run(core.describeTool(r)),
      report: (u: RunUpdate) => run(core.report(u)),
      audit: (e: AuditRecord) => run(core.audit(e))
    },
    dispose: () => runtime.dispose()
  }
}
export type RuntimeActivities = ReturnType<typeof createRuntimeActivities>["activities"]
