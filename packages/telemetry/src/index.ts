import { FetchHttpClient } from "effect/http";
import { Layer } from "effect";
import { Otlp, OtlpSerialization } from "effect/observability";

/**
 * Exports Effect spans, logs and metrics over OTLP/HTTP (JSON), configured from the standard OpenTelemetry
 * environment variables. Nothing is exported, and nothing is sent anywhere, unless an endpoint is set AND the
 * signal is enabled, for example:
 *
 *   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318  OTEL_TRACES_EXPORTER=otlp
 *
 * Provide it in the same layer as the services whose spans you want exported; buffered telemetry is flushed when
 * that layer's scope closes (graceful shutdown). Trace context is not yet propagated across Temporal or HTTP calls.
 */
export const TelemetryLive = (serviceName: string, serviceVersion?: string) =>
  Otlp.layerFromConfig({ resource: { serviceName, serviceVersion } }).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );
