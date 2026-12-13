import { Cause, Effect, Exit, Layer, Option, Tracer } from "effect"
import { FetchHttpClient } from "effect/http"
import { Otlp, OtlpSerialization } from "effect/observability"

/** A span with this name and an external parent becomes the root of that parent's trace, with the parent's span id. */
export const RUN_ROOT_SPAN = "agent.run"

// A failed span records the error message and its whole cause chain, which can quote tool results, provider responses
// or secrets. Only the kind of error leaves the process.
const scrub = <A, E>(exit: Exit.Exit<A, E>): Exit.Exit<A, unknown> => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return exit
  const squashed = Cause.squash(exit.cause) as { _tag?: unknown; name?: unknown } | undefined
  const kind = String(squashed?._tag ?? squashed?.name ?? "Error")
  const safe = new Error(kind)
  safe.name = kind
  safe.stack = kind
  return Exit.fail(safe)
}

const GuardedTracer = Layer.effect(
  Tracer.Tracer,
  Effect.gen(function*() {
    const inner = yield* Tracer.Tracer
    return Tracer.make({
      ...(inner.context ? { context: inner.context } : {}),
      span(options) {
        const span = inner.span(options)
        const end = span.end.bind(span)
        span.end = (time, exit) => end(time, scrub(exit))
        const parent = Option.getOrUndefined(options.parent)
        if (options.name === RUN_ROOT_SPAN && parent?._tag === "ExternalSpan") {
          // Effect has no option to choose a span id, so the root takes it over here (both ids are lazy fields).
          Object.assign(span, { _traceId: parent.traceId, _spanId: parent.spanId, parent: Option.none() })
        }
        return span
      }
    })
  })
)

/**
 * Exports Effect spans, logs and metrics over OTLP/HTTP (JSON), configured from the standard OpenTelemetry
 * environment variables. Nothing is exported, and nothing is sent anywhere, unless an endpoint is set AND the
 * signal is enabled, for example:
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318  OTEL_TRACES_EXPORTER=otlp
 *
 * Provide it in the same layer as the services whose spans you want exported; buffered telemetry is flushed when
 * that layer's scope closes (graceful shutdown). Error messages are removed from spans before export (see `scrub`).
 * Spans of one agent run share a trace id derived from the run id (arc-runtime `runTrace`).
 */
export const TelemetryLive = (serviceName: string, serviceVersion?: string) =>
  GuardedTracer.pipe(
    Layer.provideMerge(Otlp.layerFromConfig({ resource: { serviceName, serviceVersion } })),
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer)
  )
