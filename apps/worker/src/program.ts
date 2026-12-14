import { configProvider, secretsProvider } from "@agent-platform/arc-config"
import {
  type AgentSpec,
  BoxBrain,
  compileSpec,
  decodeSpec,
  LlmBrain,
  ModelGateway,
  openAICompatGateway,
  routingGateway,
  type ToolCatalog
} from "@agent-platform/arc-llm"
import { anthropicGateway } from "@agent-platform/arc-llm/anthropic"
import { mergeCatalogs } from "@agent-platform/arc-mcp"
import {
  AgentRegistry,
  CedarPolicyLive,
  RegistryError,
  reporterLayerFromPromises,
  runtimeLayer
} from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import {
  controlApiLimits,
  fetchAgentDefinitions,
  httpReporter,
  keepAgentRegistered,
  postAgentRegistration
} from "@agent-platform/control-api"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Data, Effect, Layer, Option, Redacted, Ref } from "effect"
import { type ControlApi, integrationOf, plan, savedIntegrations, serveIntegration, versionOf } from "./integrations"
import { loadSpecs } from "./specs"

// One worker for every agent, whether a spec file in a folder or one made in the console: adding a scenario needs no
// code, only an agent, an API integration saved in the console and, to run it, a job. When agents or integrations
// change, the worker stops and starts again with the new set; runs wait in Temporal meanwhile. Spec files are read
// again every few seconds too, so an edited file needs no restart; one that cannot be read keeps the last good set. Configuration:
// TEMPORAL_ADDRESS, TASK_QUEUE, CONTROL_API_URL, INGEST_TOKEN, TENANT, AGENTS_DIR (default agents/specs),
// REST_INTERNAL_HOSTS (none). A spec picks its model with model.provider: `ollama` (OLLAMA_URL), `anthropic`
// (ANTHROPIC_API_KEY) or `openai` (OPENAI_BASE_URL, OPENAI_API_KEY); without one, MODEL_PROVIDER (default anthropic).
// BOX_URL (none): every model step is run by the box there (docs/box.md), and the model settings above are not used.

class BadSetting extends Data.TaggedError("BadSetting")<{ readonly message: string }> {}

/** An agent's tool belongs to an integration that is not being served: it must not be registered without its version. */
export class IntegrationUnresolved
  extends Data.TaggedError("IntegrationUnresolved")<{ readonly agent: string; readonly integration: string }>
{}

/** The agents made in the console. One that cannot be read is left out: it must not stop the others. */
const consoleSpecs = (api: ControlApi) =>
  fetchAgentDefinitions(api.apiUrl, api.ingestToken, api.tenant).pipe(
    Effect.flatMap((all) =>
      Effect.forEach(all, (raw) =>
        decodeSpec(raw).pipe(
          Effect.tapError((e) => Effect.logWarning(`a console agent cannot be read: ${e.reason}`)),
          Effect.option
        ))
    ),
    Effect.map((all) => all.flatMap((o) => Option.isSome(o) ? [o.value] : []))
  )

/** What could be served right now. An agent file wins over a console agent with its id. */
const lookNow = (api: ControlApi, files: ReadonlyArray<AgentSpec>) =>
  Effect.gen(function*() {
    const made = (yield* consoleSpecs(api)).filter((m) => !files.some((f) => f.id === m.id))
    const planned = yield* plan([...files, ...made], yield* savedIntegrations(api))
    return { ...planned, fromConsole: new Set(made.map((m) => m.id)), version: versionOf(planned) }
  })
type Look = Effect.Success<ReturnType<typeof lookNow>>

const notServed = (l: Look) => l.skipped.map((s) => `not serving ${s.agent}: ${s.reason}`).join("; ")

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

  const folder = yield* configProvider({ documents: {}, folders: { agents: agentsDir } })
  // A bad file at startup stops the worker; later, while someone edits one, the last good set is served.
  const goodFiles = yield* Ref.make(yield* loadSpecs(folder))
  const secrets = yield* secretsProvider()

  const defaultProvider = yield* Config.String("MODEL_PROVIDER").pipe(Config.withDefault("anthropic"))
  const ollamaUrl = yield* Config.String("OLLAMA_URL").pipe(Config.withDefault("http://host.docker.internal:11434"))
  const openaiUrl = yield* Config.option(Config.String("OPENAI_BASE_URL"))
  const openaiKey = yield* Config.option(Config.Redacted("OPENAI_API_KEY"))
  const boxUrl = yield* Config.option(Config.URL("BOX_URL"))
  if (Option.isSome(boxUrl) && !["http:", "https:"].includes(boxUrl.value.protocol)) {
    return yield* Effect.fail(new BadSetting({ message: "BOX_URL must be an http or https URL" }))
  }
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

  // Once per new message, not once per look.
  const badFile = yield* Ref.make("")
  let said = ""
  const tell = (message: string) => {
    if (message === said) return Effect.void
    said = message
    return message === "" ? Effect.void : Effect.logWarning(message)
  }
  const files = loadSpecs(folder).pipe(
    Effect.tap((specs) => Ref.set(goodFiles, specs)),
    Effect.tap(() => Ref.set(badFile, "")),
    Effect.catch((e) =>
      Effect.gen(function*() {
        if ((yield* Ref.getAndSet(badFile, e.reason)) !== e.reason) {
          yield* Effect.logWarning(`agent files: ${e.reason}; serving the last good set`)
        }
        return yield* Ref.get(goodFiles)
      })
    )
  )
  const look = Effect.flatMap(files, (now) => lookNow(api, now)).pipe(Effect.option)

  /** Waits until at least one agent can be served: the worker may start before the API or its integrations exist. */
  const untilServable = Effect.gen(function*() {
    while (true) {
      const now = yield* look
      if (Option.isNone(now)) yield* tell("cannot reach the control API; waiting")
      else if (now.value.ready.length > 0) return now.value
      else {
        yield* tell(
          `${notServed(now.value) || "no agents yet: add a file or make one in the console"}; waiting`
        )
      }
      yield* Effect.sleep("5 seconds")
    }
  })

  /** Returns when what should be served is no longer `version`. While the API cannot be reached, nothing changes. */
  const untilChanged = (version: string) =>
    Effect.gen(function*() {
      while (true) {
        yield* Effect.sleep("5 seconds")
        const now = yield* look
        if (Option.isNone(now)) continue
        yield* tell(notServed(now.value))
        if (now.value.version !== version) return
      }
    })

  const serve = (now: Look) =>
    Effect.scoped(Effect.gen(function*() {
      const catalog = yield* Effect.reduce(
        now.needed,
        () => ({}) as ToolCatalog,
        (soFar, saved) =>
          Effect.flatMap(
            serveIntegration(saved, { ...api, secrets, internalHosts }),
            (served) => mergeCatalogs(soFar, served)
          )
      )
      const registry = new AgentRegistry()
      const registrations = []
      const versions = new Map(now.needed.map((i) => [i.id, i.version]))
      for (const spec of now.ready) {
        const { declaration, impls } = yield* compileSpec(spec, catalog)
        // The versions of the APIs it reads: every run records them and is held to them.
        const integrations: Record<string, string> = {}
        for (const tool of spec.tools) {
          const id = integrationOf(tool)
          const version = versions.get(id)
          if (version === undefined) {
            return yield* Effect.fail(new IntegrationUnresolved({ agent: spec.id, integration: id }))
          }
          integrations[id] = version
        }
        const served = { ...declaration, integrations }
        yield* Effect.try({
          try: () => registry.register(served, impls),
          catch: (e) => e instanceof RegistryError ? e : new RegistryError({ reason: `cannot register ${spec.id}` })
        })
        const source = now.fromConsole.has(spec.id) ? { source: "console" as const } : {}
        registrations.push({ ...served, ...source, spec, tenant: api.tenant })
      }
      const services = runtimeLayer({
        registry,
        policy: CedarPolicyLive,
        limits: controlApiLimits(api.apiUrl, api.ingestToken),
        brain: Option.isSome(boxUrl)
          ? BoxBrain(now.ready, catalog, { url: boxUrl.value, defaultProvider })
          : LlmBrain(now.ready, catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, gateway))),
        reporter: reporterLayerFromPromises(httpReporter(api.apiUrl, api.ingestToken))
      })
      for (const registration of registrations) {
        yield* Effect.forkScoped(
          keepAgentRegistered((signal) =>
            postAgentRegistration(api.apiUrl, api.ingestToken, registration, fetch, signal)
          )
        )
      }
      const where = Option.isSome(boxUrl) ? `, model steps in the box at ${boxUrl.value.origin}` : ""
      yield* Effect.logInfo(`serving ${registrations.map((r) => r.id).join(", ")} for ${api.tenant}${where}`)
      return yield* runWorker({
        layer: Layer.merge(services, TelemetryLive("agent-worker")),
        taskQueue,
        address,
        // Starting again for a new agent must not cancel a call under way for another. As long as a model call may take.
        drainTime: "2 minutes"
      })
    }))

  while (true) {
    const now = yield* untilServable
    yield* tell(notServed(now))
    yield* Effect.raceFirst(serve(now), untilChanged(now.version))
    yield* Effect.logInfo("agents or integrations changed: starting again")
  }
}))
