import { secretsProvider } from "@agent-platform/arc-config"
import { dbCatalog, dbCatalogRoot, loadSource } from "@agent-platform/arc-db"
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
import {
  controlApiLimits,
  fetchBinding,
  httpReporter,
  keepAgentRegistered,
  postAgentRegistration
} from "@agent-platform/control-api"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Effect, Layer, Option, Redacted } from "effect"
import { staffSpec } from "./spec"

// Worker for use case 03. The only use-case code is this wiring and the spec: the queries are reviewed data
// (db-catalog/shop), and which login a run uses is the control API's answer for its tenant and job.
// Configuration: as the triage worker (TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN, TENANT,
// MODEL_PROVIDER, MODEL_MODE, ...), the connection strings in the secret store, and DB_ALLOW_PLAINTEXT=on for a local
// database without TLS.
export const program = Effect.scoped(Effect.gen(function*() {
  const address = yield* Config.String("TEMPORAL_ADDRESS").pipe(Config.withDefault("localhost:7233"))
  const taskQueue = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"))
  const apiUrl = yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787"))
  const ingestToken = Redacted.value(
    yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")))
  )
  const tenant = yield* Config.String("TENANT").pipe(Config.withDefault("acme"))
  const plaintext = yield* Config.Literals(["on", "off"], "DB_ALLOW_PLAINTEXT").pipe(
    Config.withDefault("off" as "on" | "off")
  )
  const mode = yield* Config.Literals(["live", "record", "replay"], "MODEL_MODE").pipe(
    Config.withDefault("live" as GatewayMode)
  )
  const fixtures = yield* Config.String("MODEL_FIXTURES").pipe(Config.withDefault("./fixtures"))

  const spec = yield* staffSpec
  const source = yield* loadSource(dbCatalogRoot, "shop")
  const catalog = dbCatalog({
    source,
    secrets: yield* secretsProvider(),
    allowPlaintext: plaintext === "on",
    loginFor: (q) => fetchBinding(apiUrl, ingestToken, { ...q, slot: `db.${source.id}.url` })
  })
  const { declaration, impls } = yield* compileSpec(spec, catalog)

  const defaultProvider = yield* Config.String("MODEL_PROVIDER").pipe(Config.withDefault("anthropic"))
  const openaiUrl = yield* Config.option(Config.String("OPENAI_BASE_URL"))
  const openaiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"))
  const live = mode === "replay" ? undefined : routingGateway(defaultProvider, {
    anthropic: anthropicGateway(),
    ...(Option.isSome(openaiUrl)
      ? {
        openai: openAICompatGateway({
          baseUrl: openaiUrl.value,
          apiKey: Option.isSome(openaiKey) ? Redacted.value(openaiKey.value) : undefined
        })
      }
      : {})
  })
  const services = runtimeLayer({
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    limits: controlApiLimits(apiUrl, ingestToken),
    brain: LlmBrain([spec], catalog).pipe(Layer.provide(gatewayLayer(mode, fixtures, live))),
    reporter: reporterLayerFromPromises(httpReporter(apiUrl, ingestToken))
  })
  yield* Effect.forkScoped(
    keepAgentRegistered((signal) =>
      postAgentRegistration(apiUrl, ingestToken, { ...declaration, spec, tenant }, fetch, signal)
    )
  )
  return yield* runWorker({ layer: Layer.merge(services, TelemetryLive("agent-worker")), taskQueue, address })
}))
