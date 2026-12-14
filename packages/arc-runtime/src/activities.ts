import { ApplicationFailure, Context } from "@temporalio/activity"
import { Cause, Effect, Exit, Layer, ManagedRuntime } from "effect"
import { CaptureContentFromEnv } from "./content"
import * as core from "./core"
import { type BrainContext, Recorder, Reporter, type RuntimeServices } from "./services"
import { runTrace } from "./trace"
import type { Args, AuditRecord, RunUpdate, StepRecord } from "./types"

export const POLICY_VIOLATION = "PolicyViolation"
const RECORD_FAILED = "RecordFailed"

/** Maps a typed runtime error to the failure Temporal should record. Policy violations are never retried. */
function toTemporalError(e: unknown): Error {
  const tagged = e as { _tag?: string; message?: string }
  if (tagged?._tag === POLICY_VIOLATION) {
    return ApplicationFailure.nonRetryable(`policy does not allow this call`, POLICY_VIOLATION)
  }
  if (tagged?._tag === "InvalidArgs" || tagged?._tag === "RegistryError" || tagged?._tag === "DefinitionChanged") {
    return ApplicationFailure.nonRetryable(tagged.message ?? tagged._tag, tagged._tag)
  }
  if (tagged?._tag === "BrainFailed" && (e as { retryable?: boolean }).retryable === false) {
    return ApplicationFailure.nonRetryable(
      `brain failed: ${String((e as { cause?: unknown }).cause)}`,
      "BrainFailedFatal"
    )
  }
  if (tagged?._tag === "ReportFailed") {
    // Named so the workflow can tell it from a call that failed. Retried like any failure.
    const cause = (e as { cause?: unknown }).cause
    return ApplicationFailure.create({
      message: "the run could not be recorded",
      type: RECORD_FAILED,
      ...(cause instanceof Error ? { cause } : {})
    })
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
  // provideMerge, so a ConfigProvider the use case's layers supply also decides content capture.
  const runtime = ManagedRuntime.make(CaptureContentFromEnv.pipe(Layer.provideMerge(layer)))
  const run = async <A, E>(name: string, program: Effect.Effect<A, E, RuntimeServices>): Promise<A> => {
    // Temporal cancels or times out an activity through this signal; passing it interrupts the fiber, so a
    // cancelled call does not keep running (a payment call, for example) after the activity is gone.
    const context = (() => {
      try {
        return Context.current()
      } catch {
        return undefined
      }
    })()
    const signal = context?.cancellationSignal
    const runId = context?.info.workflowExecution?.workflowId
    const recorded = runId === undefined ?
      program :
      Effect.flatMap(Reporter, (reporter) =>
        program.pipe(Effect.provideService(Recorder, {
          runId,
          activityId: context!.info.activityId,
          attempt: context!.info.attempt,
          write: reporter.event
        })))
    // Every activity joins the run's trace. The first one (startRun) is its root span.
    const traced = runId === undefined ? program : recorded.pipe(
      Effect.withSpan(name === "startRun" ? "agent.run" : `arc.activity.${name}`, {
        parent: runTrace(runId),
        attributes: { "arc.run_id": runId, "temporal.attempt": context!.info.attempt }
      }),
      Effect.annotateLogs({ runId })
    )
    const exit = await runtime.runPromiseExit(traced, signal ? { signal } : {})
    if (Exit.isSuccess(exit)) return exit.value
    throw toTemporalError(Cause.squash(exit.cause))
  }

  // Build the layers now, so a bad policy or config fails at startup instead of on the first activity.
  const ready = runtime.runPromise(Effect.void)

  return {
    ready,
    activities: {
      startRun: (input: unknown) => run("startRun", core.startRun(input)),
      nextStep: (ctx: BrainContext) => run("nextStep", core.nextStep(ctx)),
      checkPolicy: (r: Parameters<typeof core.checkPolicy>[0]) => run("checkPolicy", core.checkPolicy(r)),
      requestApproval: (r: Parameters<typeof core.requestApproval>[0]) =>
        run("requestApproval", core.requestApproval(r)),
      callTool: (r: Parameters<typeof core.callTool>[0]) => run("callTool", core.callTool(r)),
      describeTool: (r: Parameters<typeof core.describeTool>[0]) => run("describeTool", core.describeTool(r)),
      say: (r: Parameters<typeof core.say>[0]) => run("say", core.say(r)),
      report: (u: RunUpdate) => run("report", core.report(u)),
      audit: (e: AuditRecord) => run("audit", core.audit(e))
    },
    dispose: () => runtime.dispose()
  }
}
export type RuntimeActivities = ReturnType<typeof createRuntimeActivities>["activities"]
