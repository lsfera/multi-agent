import { httpReporter } from "@agent-platform/control-api";
import { CedarPolicyLive, reporterLayerFromPromises, runtimeLayer, AgentRegistry } from "@agent-platform/arc-runtime";
import { runWorker } from "@agent-platform/arc-runtime/worker";
import { compileSpec, gatewayLayer, LlmBrain, routingGateway, type GatewayMode } from "@agent-platform/arc-llm";
import { anthropicGateway } from "@agent-platform/arc-llm/anthropic";
import { TelemetryLive } from "@agent-platform/telemetry";
import { Config, Effect, Layer, Redacted } from "effect";
import { triageCatalog } from "./catalog";
import { demoServices } from "./demo-services";
import { triageSpec } from "./spec";

// Example worker for use case 02. The only use-case code is the catalog (connectors) and the spec file.
// Configuration: TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN, plus
//   MODEL_PROVIDER (default anthropic), MODEL_MODE  live | record | replay (default live), MODEL_FIXTURES (default ./fixtures), ANTHROPIC_API_KEY (live, record).
export const program = Effect.scoped(Effect.gen(function* () {
  const address = yield* Config.String("TEMPORAL_ADDRESS").pipe(Config.withDefault("localhost:7233"));
  const taskQueue = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"));
  const apiUrl = yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787"));
  const ingestToken = yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")));
  const mode = yield* Config.Literals(["live", "record", "replay"], "MODEL_MODE").pipe(Config.withDefault("live" as GatewayMode));
  const fixtures = yield* Config.String("MODEL_FIXTURES").pipe(Config.withDefault("./fixtures"));

  const spec = yield* triageSpec;
  const catalog = triageCatalog(demoServices());
  const { declaration, impls } = yield* compileSpec(spec, catalog);

  // Providers are registered here, at deployment; a spec picks one with model.provider or gets MODEL_PROVIDER.
  const defaultProvider = yield* Config.String("MODEL_PROVIDER").pipe(Config.withDefault("anthropic"));
  const live = mode === "replay" ? undefined : routingGateway(defaultProvider, { anthropic: anthropicGateway() });
  const brain = LlmBrain([spec], catalog).pipe(Layer.provide(gatewayLayer(mode, fixtures, live)));
  const services = runtimeLayer({
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    brain,
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, Redacted.value(ingestToken))),
  });
  return yield* runWorker({ layer: Layer.merge(services, TelemetryLive("agent-worker")), taskQueue, address });
}));
