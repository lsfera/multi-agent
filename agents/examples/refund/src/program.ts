import { CedarPolicyLive, reporterLayerFromPromises, runtimeLayer } from "@agent-platform/arc-runtime"
import { runWorker, workOf } from "@agent-platform/arc-runtime/worker"
import {
  controlApiLimits,
  httpReporter,
  keepAgentRegistered,
  postAgentRegistration
} from "@agent-platform/control-client"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Effect, Layer, Redacted } from "effect"
import { ScriptedRefundBrain } from "./brain"
import { refundAgent } from "./declaration"
import { demoServices } from "./demo-services"
import { buildRegistry } from "./domain"

// Example worker entrypoint: the refund use case on the generic runtime, reporting to the control API.
// Not for a Temporal that checks who calls: it reads no secrets, so it has no credential to give.
// Configuration: TEMPORAL_ADDRESS, TASK_QUEUE, TEMPORAL_NAMESPACE, CONTROL_API_URL, INGEST_TOKEN, TENANT (and POLICY_DIR for Cedar).
export const program = Effect.scoped(Effect.gen(function*() {
  const apiUrl = yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787"))
  const ingestToken = yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")))
  // The tenant whose console shows this agent. "acme" is the demo tenant, like the other development defaults.
  const tenant = yield* Config.String("TENANT").pipe(Config.withDefault("acme"))

  const services = runtimeLayer({
    tenant,
    registry: buildRegistry(demoServices()),
    policy: CedarPolicyLive,
    limits: controlApiLimits(apiUrl, Redacted.value(ingestToken)),
    brain: ScriptedRefundBrain,
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, Redacted.value(ingestToken)))
  })
  // Spans from the runtime programs are exported with the services; the buffer is flushed when the worker stops.
  const layer = Layer.merge(services, TelemetryLive("agent-worker"))
  // Announce the agent to the control API, in the background for as long as the worker runs.
  yield* Effect.forkScoped(
    keepAgentRegistered((signal, servedForMs) =>
      postAgentRegistration(
        apiUrl,
        Redacted.value(ingestToken),
        { ...refundAgent, tenant, servedForMs },
        fetch,
        signal
      )
    )
  )
  return yield* runWorker({ layer, ...(yield* workOf(tenant)) })
}))
