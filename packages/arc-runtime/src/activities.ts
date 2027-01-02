import type { ReadCard, ReadCardResult, TriedOperation, TryOperation } from "@agent-platform/contracts"
import { ApplicationFailure, Context } from "@temporalio/activity"
import { Cause, Effect, Exit, Layer, ManagedRuntime, Match, Option } from "effect"
import { CaptureContentFromEnv } from "./content"
import * as core from "./core"
import { apiAway, type RuntimeError } from "./errors"
import { recorderFor } from "./record"
import { type BrainContext, CurrentRun, Recorder, RecordNone, Reporter, type RuntimeServices } from "./services"
import { runTrace } from "./trace"
import type { AuditRecord, RunUpdate } from "./types"

export const POLICY_VIOLATION = "PolicyViolation"
const RECORD_FAILED = "RecordFailed"

const fatal = (e: { readonly _tag: string; readonly message: string }) =>
  ApplicationFailure.nonRetryable(e.message || e._tag, e._tag)

/**
 * Maps a typed runtime error to the failure Temporal should record. Every error is named, so a new one does not
 * compile until it is decided here. Policy violations are never retried; the rest are retried as they are.
 */
export const toTemporalError = (e: RuntimeError): Error =>
  Match.valueTags(e, {
    PolicyViolation: () => ApplicationFailure.nonRetryable("policy does not allow this call", POLICY_VIOLATION),
    InvalidArgs: fatal,
    RegistryError: fatal,
    DefinitionChanged: fatal,
    // Not tried again as it is: the workflow asks for the step anew, on any worker.
    ServedElsewhere: fatal,
    InvalidRun: fatal,
    // Not retried: another attempt reaches the same worker's queue, which is the wrong one.
    WrongTenant: fatal,
    BrainFailed: (e): Error =>
      e.retryable === false
        ? ApplicationFailure.nonRetryable(`brain failed: ${String(e.cause)}`, "BrainFailedFatal")
        : e,
    // Named so the workflow can tell it from a call that failed. Retried like any failure.
    // Refused is not retried: the peer has said no.
    PeerFailed: (e): Error => e.refused ? ApplicationFailure.nonRetryable(e.message, "PeerRefused") : e,
    RecordFailed: (e) =>
      ApplicationFailure.create({
        message: "the run could not be recorded",
        type: RECORD_FAILED,
        ...(e.cause instanceof Error ? { cause: e.cause } : {})
      }),
    PolicyUnavailable: (e) => e,
    ToolFailed: (e) => e,
    ReportFailed: (e) => e
  })

/**
 * How often a model, or a tool, that fails is asked. Temporal makes those steps more often than this (workflow.ts), for
 * what is no failure of theirs: a step lost on its way to a worker, or with it, and a control API that is away.
 */
const OWN_TRIES = 3
/** How long before a step that waits for the control API is made again: twice as long each time. */
const AWAY_MS = 500
const AWAY_MAX_MS = 30_000

/** The failure of a model's or a tool's step at this try, so that it is made again as often as its reason deserves. */
export const atTry = (attempt: number, waitsForApi: boolean) => (e: RuntimeError): Error => {
  const error = toTemporalError(e)
  if (error instanceof ApplicationFailure && error.nonRetryable) return error
  const failure = {
    message: error.message,
    type: e._tag,
    ...(error.cause instanceof Error ? { cause: error.cause } : {})
  }
  if (waitsForApi && apiAway(e)) {
    const nextRetryDelay = Math.min(AWAY_MS * 2 ** (attempt - 1), AWAY_MAX_MS)
    return ApplicationFailure.create({ ...failure, nextRetryDelay })
  }
  return attempt < OWN_TRIES ? error : ApplicationFailure.create({ ...failure, nonRetryable: true })
}

/** A defect or an interruption: no typed error to map. Its text is not sent on, as it could quote anything. */
const unexpected = (cause: Cause.Cause<unknown>): Error => {
  const d = Cause.squash(cause)
  return d instanceof Error ? d : new Error("the activity failed unexpectedly")
}

/**
 * How often a step says that it is still going, where the workflow asks for it (`heartbeatTimeout`, three times this):
 * a step lost with its worker is then soon made by another one.
 */
export const SIGN_OF_LIFE_MS = 10_000

/**
 * The edge. This is the only place the Effect runtime runs for agent execution: each Temporal activity
 * runs one core program on a shared ManagedRuntime built from the Layers the use case supplies.
 * Workflow code stays plain TypeScript (deterministic) and never imports Effect.
 */
export function createRuntimeActivities<E>(
  layer: Layer.Layer<RuntimeServices, E>,
  /** What makes a person's test call of a saved API. Without it none is made. */
  tryOperation: (call: TryOperation) => Effect.Effect<TriedOperation> = () =>
    Effect.succeed({ ok: false, reason: "failed" }),
  /** What reads the card of an agent elsewhere. Without it none is read. */
  readCard: (call: ReadCard) => Effect.Effect<ReadCardResult> = () => Effect.succeed({ ok: false, reason: "failed" })
) {
  // provideMerge, so a ConfigProvider the use case's layers supply also decides content capture.
  const runtime = ManagedRuntime.make(CaptureContentFromEnv.pipe(Layer.provideMerge(layer)))
  const run = async <A, E extends RuntimeError>(
    name: string,
    program: Effect.Effect<A, E, RuntimeServices | Recorder>,
    /** `model`: its answer is kept until it is recorded, as another try would pay for another one. */
    asks?: "model" | "tool"
  ): Promise<A> => {
    // Temporal cancels or times out an activity through this signal; passing it interrupts the fiber, so a
    // cancelled call does not keep running (a payment call, for example) after the activity is gone.
    const context = (() => {
      try {
        return Context.current()
      } catch {
        return undefined
      }
    })()
    const info = context?.info
    const runId = info?.workflowExecution?.workflowId
    // Outside an activity of a run (an activity function called on its own) there is no run to record against.
    const prepared = info === undefined || runId === undefined
      ? program.pipe(Effect.provide(RecordNone))
      : Effect.gen(function*() {
        const reporter = yield* Reporter
        const recorder = yield* recorderFor({
          runId,
          activityId: info.activityId,
          attempt: info.attempt,
          write: reporter.event,
          patient: asks === "model"
        })
        return yield* program.pipe(
          Effect.provideService(Recorder, recorder),
          // Temporal gives an activity no start time of its run: the first activity's is the nearest, and the
          // workflow's own first report replaces it.
          Effect.provideService(CurrentRun, {
            runId,
            scheduledAt: new Date(info.scheduledTimestampMs).toISOString()
          })
        )
      }).pipe(
        // Every activity joins the run's trace. The first one (startRun) is its root span.
        Effect.withSpan(name === "startRun" ? "agent.run" : `arc.activity.${name}`, {
          parent: runTrace(runId),
          attributes: { "arc.run_id": runId, "temporal.attempt": info.attempt }
        }),
        Effect.annotateLogs({ runId })
      )
    const signal = context?.cancellationSignal
    // Temporal's answer to a sign of life may be that it has given the step up: `signal` then breaks it off here too.
    const alive = info?.heartbeatTimeoutMs ? setInterval(() => context?.heartbeat(), SIGN_OF_LIFE_MS) : undefined
    // The program's own errors are mapped here; what is left (building the layers) is thrown as it is.
    const failed = asks && info ? atTry(info.attempt, asks === "tool") : toTemporalError
    const exit = await runtime.runPromiseExit(prepared.pipe(Effect.mapError(failed)), signal ? { signal } : {})
      .finally(() => clearInterval(alive))
    if (Exit.isSuccess(exit)) return exit.value
    const failure = Cause.findErrorOption(exit.cause)
    throw Option.isSome(failure) && failure.value instanceof Error ? failure.value : unexpected(exit.cause)
  }

  // Build the layers now, so a bad policy or config fails at startup instead of on the first activity.
  const ready = runtime.runPromise(Effect.void)

  return {
    ready,
    activities: {
      startRun: (input: unknown, options?: Parameters<typeof core.startRun>[1]) =>
        run("startRun", core.startRun(input, options)),
      nextStep: (ctx: BrainContext) => run("nextStep", core.nextStep(ctx), "model"),
      checkPolicy: (r: Parameters<typeof core.checkPolicy>[0]) => run("checkPolicy", core.checkPolicy(r)),
      authorizeDelegation: (r: Parameters<typeof core.authorizeDelegation>[0]) =>
        run("authorizeDelegation", core.authorizeDelegation(r)),
      requestApproval: (r: Parameters<typeof core.requestApproval>[0]) =>
        run("requestApproval", core.requestApproval(r)),
      peerSend: (r: Parameters<typeof core.peerSend>[0]) => run("peerSend", core.peerSend(r)),
      peerGet: (r: Parameters<typeof core.peerGet>[0]) => run("peerGet", core.peerGet(r)),
      peerCancel: (r: Parameters<typeof core.peerCancel>[0]) => run("peerCancel", core.peerCancel(r)),
      peerEnded: (r: Parameters<typeof core.peerEnded>[0]) => run("peerEnded", core.peerEnded(r)),
      callTool: (r: Parameters<typeof core.callTool>[0]) => run("callTool", core.callTool(r), "tool"),
      describeTool: (r: Parameters<typeof core.describeTool>[0]) => run("describeTool", core.describeTool(r)),
      holdWrite: (r: Parameters<typeof core.holdWrite>[0]) => run("holdWrite", core.holdWrite(r)),
      replayTool: (r: Parameters<typeof core.replayTool>[0]) => run("replayTool", core.replayTool(r)),
      notRecorded: (r: Parameters<typeof core.notRecorded>[0]) => run("notRecorded", core.notRecorded(r)),
      say: (r: Parameters<typeof core.say>[0]) => run("say", core.say(r)),
      report: (u: RunUpdate) => run("report", core.report(u)),
      takeTurn: (u: RunUpdate) => run("takeTurn", core.takeTurn(u)),
      audit: (e: AuditRecord) => run("audit", core.audit(e)),
      // Not a run's step: there is no run to record it against.
      tryOperation: (call: TryOperation) => runtime.runPromise(tryOperation(call)),
      readCard: (call: ReadCard) => runtime.runPromise(readCard(call))
    },
    dispose: () => runtime.dispose()
  }
}
export type RuntimeActivities = ReturnType<typeof createRuntimeActivities>["activities"]
