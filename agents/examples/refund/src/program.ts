import { httpReporter } from "@agent-platform/control-api";
import { CedarPolicyLive, reporterLayerFromPromises, runtimeLayer } from "@agent-platform/arc-runtime";
import { runWorker } from "@agent-platform/arc-runtime/worker";
import { Config, Effect, Redacted } from "effect";
import { ScriptedRefundBrain } from "./brain";
import { demoServices } from "./demo-services";
import { buildRegistry } from "./domain";

// Example worker entrypoint: the refund use case on the generic runtime, reporting to the control API.
// Configuration: TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN (and POLICY_DIR for Cedar).
export const program = Effect.scoped(Effect.gen(function* () {
  const address = yield* Config.String("TEMPORAL_ADDRESS").pipe(Config.withDefault("localhost:7233"));
  const taskQueue = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"));
  const apiUrl = yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787"));
  const ingestToken = yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")));

  const layer = runtimeLayer({
    registry: buildRegistry(demoServices()),
    policy: CedarPolicyLive,
    brain: ScriptedRefundBrain,
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, Redacted.value(ingestToken))),
  });
  return yield* runWorker({ layer, taskQueue, address });
}));
