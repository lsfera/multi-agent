import { secretsProvider } from "@agent-platform/arc-config"
import {
  compileSpec,
  gatewayLayer,
  type GatewayMode,
  LlmBrain,
  openAICompatGateway,
  routingGateway
} from "@agent-platform/arc-llm"
import { anthropicGateway } from "@agent-platform/arc-llm/anthropic"
import {
  AgentRegistry,
  CedarPolicyLive,
  reporterLayerFromPromises,
  runtimeLayer,
  tenantQueue
} from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import {
  controlApiLimits,
  httpReporter,
  keepAgentRegistered,
  postAgentRegistration
} from "@agent-platform/control-client"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Effect, Layer, Option, Redacted } from "effect"
import { triageCatalog } from "./catalog"
import { demoServices } from "./demo-services"
import { withMcpTools } from "./mcp-tools"
import { scopedModelKey } from "./model-keys"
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
  // MCP_CATALOG: a catalog id installed by hand, or `granted` for what was granted in the console (mcp-tools.ts).
  // Read at startup: a worker picks up a new grant when it restarts.
  const builtIn = triageCatalog(demoServices())
  const mcpMode = yield* Config.option(Config.String("MCP_CATALOG"))
  const mcpUrl = yield* Config.option(Config.String("MCP_URL"))
  const { catalog, versions } = Option.isSome(mcpMode)
    ? yield* withMcpTools(builtIn, {
      mode: mcpMode.value,
      tenant,
      url: Option.getOrUndefined(mcpUrl),
      apiUrl,
      ingestToken: Redacted.value(ingestToken)
    })
    : { catalog: builtIn, versions: new Map<string, { hash: string; tools: ReadonlySet<string> }>() }
  const compiled = yield* compileSpec(spec, catalog)
  // The granted catalog servers its tools come from: every run records their versions and is held to them.
  const integrations = Object.fromEntries(
    [...versions].filter(([, v]) => spec.tools.some((t) => v.tools.has(t))).map(([id, v]) => [id, v.hash])
  )
  const declaration = { ...compiled.declaration, integrations }
  const { impls } = compiled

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
  // LLM_KEY_SCOPES=on: the key follows the tenant and job (config/scopes.json and the console). Off: one key from the
  // environment, as before. Replay calls no model, so it needs no key.
  const scoped = yield* Config.Literals(["on", "off"], "LLM_KEY_SCOPES").pipe(
    Config.withDefault("off" as "on" | "off")
  )
  const secrets = yield* secretsProvider()
  const brain = LlmBrain(
    [spec],
    catalog,
    scoped === "on" && mode !== "replay"
      ? {
        credential: scopedModelKey({
          apiUrl,
          ingestToken: Redacted.value(ingestToken),
          defaultProvider,
          secrets
        })
      }
      : {}
  ).pipe(Layer.provide(gatewayLayer(mode, fixtures, live)))
  const services = runtimeLayer({
    tenant,
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    limits: controlApiLimits(apiUrl, Redacted.value(ingestToken)),
    brain,
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, Redacted.value(ingestToken)))
  })
  // Announce the agent to the control API, in the background for as long as the worker runs.
  yield* Effect.forkScoped(
    keepAgentRegistered((signal) =>
      postAgentRegistration(apiUrl, Redacted.value(ingestToken), { ...declaration, spec, tenant }, fetch, signal)
    )
  )
  return yield* runWorker({
    layer: Layer.merge(services, TelemetryLive("agent-worker")),
    taskQueue: tenantQueue(taskQueue, tenant),
    address
  })
}))
