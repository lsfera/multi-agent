import {
  compileSpec,
  gatewayLayer,
  type GatewayMode,
  LlmBrain,
  openAICompatGateway,
  routingGateway
} from "@agent-platform/arc-llm"
import { anthropicGateway } from "@agent-platform/arc-llm/anthropic"
import { AgentRegistry, CedarPolicyLive, reporterLayerFromPromises, runtimeLayer } from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import { httpReporter, keepAgentRegistered, postAgentRegistration } from "@agent-platform/control-api"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Effect, Layer, Option, Redacted } from "effect"
import { triageCatalog } from "./catalog"
import { demoServices } from "./demo-services"
import { triageSpec } from "./spec"

// Example worker for use case 02. The only use-case code is the catalog (connectors) and the spec file.
// Configuration: TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN, TENANT, plus
//   MODEL_PROVIDER (anthropic | openai, default anthropic), OPENAI_BASE_URL and OPENAI_API_KEY (optional) for the openai provider, MODEL_MODE  live | record | replay (default live), MODEL_FIXTURES (default ./fixtures), ANTHROPIC_API_KEY (live, record).
export const program = Effect.scoped(Effect.gen(function*() {
  const address = yield* Config.String("TEMPORAL_ADDRESS").pipe(Config.withDefault("localhost:7233"))
  const taskQueue = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"))
  const apiUrl = yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787"))
  const ingestToken = yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")))
  // The tenant whose console shows this agent. "acme" is the demo tenant, like the other development defaults.
  const tenant = yield* Config.String("TENANT").pipe(Config.withDefault("acme"))
  const mode = yield* Config.Literals(["live", "record", "replay"], "MODEL_MODE").pipe(
    Config.withDefault("live" as GatewayMode)
  )
  const fixtures = yield* Config.String("MODEL_FIXTURES").pipe(Config.withDefault("./fixtures"))

  const spec = yield* triageSpec
  const catalog = triageCatalog(demoServices())
  const { declaration, impls } = yield* compileSpec(spec, catalog)

  // Providers are registered here, at deployment; a spec picks one with model.provider or gets MODEL_PROVIDER.
  const defaultProvider = yield* Config.String("MODEL_PROVIDER").pipe(Config.withDefault("anthropic"))
  const openaiUrl = yield* Config.option(Config.String("OPENAI_BASE_URL"))
  const openaiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"))
  const live = mode === "replay" ? undefined : routingGateway(defaultProvider, {
    anthropic: anthropicGateway(),
    // Any OpenAI-compatible endpoint (OpenAI, Azure OpenAI, vLLM, Ollama at http://localhost:11434/v1). Registered when OPENAI_BASE_URL is set.
    ...(Option.isSome(openaiUrl)
      ? {
        openai: openAICompatGateway({
          baseUrl: openaiUrl.value,
          apiKey: Option.isSome(openaiKey) ? Redacted.value(openaiKey.value) : undefined
        })
      }
      : {})
  })
  const brain = LlmBrain([spec], catalog).pipe(Layer.provide(gatewayLayer(mode, fixtures, live)))
  const services = runtimeLayer({
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    brain,
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, Redacted.value(ingestToken)))
  })
  // Announce the agent to the control API, in the background for as long as the worker runs.
  yield* Effect.forkScoped(
    keepAgentRegistered((signal) =>
      postAgentRegistration(apiUrl, Redacted.value(ingestToken), { ...declaration, tenant }, fetch, signal)
    )
  )
  return yield* runWorker({ layer: Layer.merge(services, TelemetryLive("agent-worker")), taskQueue, address })
}))
