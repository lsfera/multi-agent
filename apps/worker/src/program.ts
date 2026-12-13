import { configProvider, secretsProvider } from "@agent-platform/arc-config"
import {
  type AgentSpec,
  compileSpec,
  LlmBrain,
  ModelGateway,
  openAICompatGateway,
  routingGateway,
  type ToolCatalog
} from "@agent-platform/arc-llm"
import { anthropicGateway } from "@agent-platform/arc-llm/anthropic"
import { mergeCatalogs } from "@agent-platform/arc-mcp"
import { AgentRegistry, CedarPolicyLive, reporterLayerFromPromises, runtimeLayer } from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import { httpReporter, keepAgentRegistered, postAgentRegistration } from "@agent-platform/control-api"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Data, Effect, Layer, Option, Redacted, Schedule } from "effect"
import { type ControlApi, plan, savedIntegrations, serveIntegration } from "./integrations"
import { loadSpecs } from "./specs"

// One worker for every agent spec in a folder: adding a scenario needs no code, only a spec, an API integration saved
// in the console and, to run it, a job. Configuration: TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN,
// TENANT, AGENTS_DIR (default agents/specs), REST_INTERNAL_HOSTS (none). A spec picks its model with model.provider:
// `ollama` (OLLAMA_URL), `anthropic` (ANTHROPIC_API_KEY) or `openai` (OPENAI_BASE_URL, OPENAI_API_KEY); without one,
// MODEL_PROVIDER (default anthropic).

class NothingToServe extends Data.TaggedError("NothingToServe")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

/** Waits until at least one agent can be served: the worker may be started before the API or its integrations exist. */
const waitForAgents = (api: ControlApi, specs: ReadonlyArray<AgentSpec>) => {
  let said = ""
  return Effect.gen(function*() {
    const planned = yield* plan(
      specs,
      yield* savedIntegrations(api).pipe(
        Effect.mapError(() => new NothingToServe({ reason: "cannot reach the control API" }))
      )
    )
    if (planned.ready.length > 0) return planned
    return yield* Effect.fail(
      new NothingToServe({ reason: planned.skipped.map((s) => `${s.agent}: ${s.reason}`).join("; ") })
    )
  }).pipe(
    // Once per new reason, not once per attempt.
    Effect.tapError((e) => {
      if (e.message === said) return Effect.void
      said = e.message
      return Effect.logWarning(`${e.message}; waiting`)
    }),
    Effect.retry(Schedule.spaced("5 seconds"))
  )
}

export const program = Effect.scoped(Effect.gen(function*() {
  const address = yield* Config.String("TEMPORAL_ADDRESS").pipe(Config.withDefault("localhost:7233"))
  const taskQueue = yield* Config.String("TASK_QUEUE").pipe(Config.withDefault("agent-runs"))
  const api: ControlApi = {
    apiUrl: yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787")),
    ingestToken: Redacted.value(
      yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")))
    ),
    tenant: yield* Config.String("TENANT").pipe(Config.withDefault("acme"))
  }
  const agentsDir = yield* Config.String("AGENTS_DIR").pipe(
    Config.withDefault(new URL("../../../agents/specs", import.meta.url).pathname)
  )
  const internal = yield* Config.String("REST_INTERNAL_HOSTS").pipe(Config.withDefault(""))
  const internalHosts = new Set(internal.split(",").map((h) => h.trim()).filter(Boolean))

  const specs = yield* loadSpecs(yield* configProvider({ documents: {}, folders: { agents: agentsDir } }))
  const secrets = yield* secretsProvider()
  const planned = yield* waitForAgents(api, specs)
  for (const s of planned.skipped) yield* Effect.logWarning(`not serving ${s.agent}: ${s.reason}`)

  let catalog: ToolCatalog = {}
  for (const saved of planned.needed) {
    catalog = yield* mergeCatalogs(catalog, yield* serveIntegration(saved, { ...api, secrets, internalHosts }))
  }
  const registry = new AgentRegistry()
  const declarations = []
  for (const spec of planned.ready) {
    const { declaration, impls } = yield* compileSpec(spec, catalog)
    registry.register(declaration, impls)
    declarations.push(declaration)
  }

  const defaultProvider = yield* Config.String("MODEL_PROVIDER").pipe(Config.withDefault("anthropic"))
  const ollamaUrl = yield* Config.String("OLLAMA_URL").pipe(Config.withDefault("http://host.docker.internal:11434"))
  const openaiUrl = yield* Config.option(Config.String("OPENAI_BASE_URL"))
  const openaiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"))
  const gateway = routingGateway(defaultProvider, {
    anthropic: anthropicGateway(),
    ollama: openAICompatGateway({ baseUrl: `${ollamaUrl.replace(/\/+$/, "")}/v1` }),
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
    registry,
    policy: CedarPolicyLive,
    brain: LlmBrain(planned.ready, catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, gateway))),
    reporter: reporterLayerFromPromises(httpReporter(api.apiUrl, api.ingestToken))
  })
  for (const declaration of declarations) {
    yield* Effect.forkScoped(
      keepAgentRegistered((signal) =>
        postAgentRegistration(api.apiUrl, api.ingestToken, { ...declaration, tenant: api.tenant }, fetch, signal)
      )
    )
  }
  yield* Effect.logInfo(`serving ${declarations.map((d) => d.id).join(", ")} for ${api.tenant}`)
  return yield* runWorker({ layer: Layer.merge(services, TelemetryLive("agent-worker")), taskQueue, address })
}))
