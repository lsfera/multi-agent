import { loadPeers, peersRoot } from "@agent-platform/arc-a2a/peers"
import { configProvider, secretsProvider, temporalCredential, tenantsRoot } from "@agent-platform/arc-config"
import { dbCatalogRoot, loadSource, sourceIds } from "@agent-platform/arc-db"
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
import { loadSkills, loadTenantSkills, skillsRoot } from "@agent-platform/arc-llm/skills"
import { catalogRoot, entryIds, loadEntry, mergeCatalogs } from "@agent-platform/arc-mcp"
import {
  AgentRegistry,
  canonicalHash,
  CedarPolicyLive,
  reporterLayerFromPromises,
  runtimeLayer
} from "@agent-platform/arc-runtime"
import { runWorker, workOf } from "@agent-platform/arc-runtime/worker"
import {
  controlApiLimits,
  elapsedMs,
  fetchAgentDefinitions,
  httpReporter,
  keepAgentRegistered,
  postAgentRegistration
} from "@agent-platform/control-client"
import { TelemetryLive } from "@agent-platform/telemetry"
import { Config, Data, Effect, Layer, Option, Redacted, Ref } from "effect"
import { randomUUID } from "node:crypto"
import { serveHealth, WorkerHealth } from "./health"
import { type ControlApi, tryOperation } from "./integrations"
import { a2aPeers, readCard } from "./peers"
import {
  type LocalCatalogs,
  type Offer,
  offersNow,
  plan,
  serveOffer,
  versionOf,
  versionsFor,
  withWholeTeams
} from "./sources"
import { loadSpecs } from "./specs"

// One worker for every agent, whether a spec file in a folder or one made in the console: adding a scenario needs no
// code, only an agent, its tools and, to run it, a job. Tools come from the API integrations saved in the console, the
// data sources of db-catalog/ the tenant has (a login per job) and the catalog servers granted to the tenant. When
// any of these change, the worker stops and starts again with the new set; runs wait in Temporal meanwhile. Spec files
// are read again every few seconds too, so an edited file needs no restart; one that cannot be read keeps the last
// good set. db-catalog and mcp-catalog are read at startup. Configuration:
// TEMPORAL_ADDRESS, TEMPORAL_TLS, TEMPORAL_TLS_CA, TASK_QUEUE, TEMPORAL_NAMESPACE (as the control API has them), the
// secret `temporal` (this tenant's credential for Temporal, none in development), CONTROL_API_URL, INGEST_TOKEN, TENANT,
// AGENTS_DIR (default agents/specs: the agents of every tenant), TENANTS_DIR (default tenants, unless AGENTS_DIR is set: a
// folder for each tenant, of which this worker reads its own agents and skills), SKILLS_DIR (default skills),
// DB_CATALOG_DIR (default db-catalog), CATALOG_DIR (default mcp-catalog), PEER_CATALOG_DIR (default peer-catalog),
// DB_ALLOW_PLAINTEXT (off: verified TLS to databases only), REST_INTERNAL_HOSTS (none), HOST_NAME (none: the name of this
// worker's machine as its installer says it, where the tenant has several and each its own tool servers), MCP_OIDC_ISSUER
// and MCP_OIDC_CLIENT_KEY (none: who gives out tokens for servers that want them, and the secret from which this tenant's
// clients there have theirs; docs/mcp.md). A spec picks its model with model.provider: `ollama` (OLLAMA_URL), `anthropic`
// (ANTHROPIC_API_KEY) or `openai` (OPENAI_BASE_URL, OPENAI_API_KEY); without one, MODEL_PROVIDER (default anthropic).
// BOX_URL (none): every model step is run by the box there (docs/box.md), and the model settings above are not used.

class BadSetting extends Data.TaggedError("BadSetting")<{ readonly message: string }> {}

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
const lookNow = (api: ControlApi, files: ReadonlyArray<AgentSpec>, local: LocalCatalogs, host?: string) =>
  Effect.gen(function*() {
    const made = (yield* consoleSpecs(api)).filter((m) => !files.some((f) => f.id === m.id))
    const { offers, notes, differs } = yield* offersNow(api, local, host)
    const planned = plan([...files, ...made], offers, local, differs)
    return { ...planned, notes, fromConsole: new Set(made.map((m) => m.id)), version: versionOf(planned) }
  })
type Look = Effect.Success<ReturnType<typeof lookNow>>

const notServed = (l: Look) => {
  const why = [...l.notes, ...l.skipped.map((s) => `not serving ${s.agent}: ${s.reason}`)].join("; ")
  return l.ready.length > 0 ? why : `${why || "no agents yet: add a file or make one in the console"}; waiting`
}

/** The repository's data sources and catalog entries: a bad one stops the worker at startup, as a bad spec file does. */
const localCatalogs = (tenant: string, tenantsDir: Option.Option<string>) => Effect.gen(function*() {
  const dbRoot = yield* Config.String("DB_CATALOG_DIR").pipe(Config.withDefault(dbCatalogRoot))
  const mcpRoot = yield* Config.String("CATALOG_DIR").pipe(Config.withDefault(catalogRoot))
  const skillDir = yield* Config.String("SKILLS_DIR").pipe(Config.withDefault(skillsRoot))
  const peerDir = yield* Config.String("PEER_CATALOG_DIR").pipe(Config.withDefault(peersRoot))
  const common = yield* loadSkills(skillDir)
  const own = Option.isSome(tenantsDir) ? yield* loadTenantSkills(tenantsDir.value, tenant, common) : []
  const local: LocalCatalogs = {
    peers: yield* loadPeers(peerDir),
    skills: [...common, ...own],
    databases: yield* Effect.forEach(yield* sourceIds(dbRoot), (id) => loadSource(dbRoot, id)),
    catalog: yield* Effect.forEach(yield* entryIds(mcpRoot), (id) => loadEntry(mcpRoot, id))
  }
  // Runs hold each source of tools under its id: a data source and a catalog server cannot share one.
  const shared = local.databases.find((d) => local.catalog.some((e) => e.entry.id === d.id))
  if (shared) {
    return yield* Effect.fail(new BadSetting({ message: `${shared.id} is both a data source and a catalog server` }))
  }
  return local
})

export const program = Effect.scoped(Effect.gen(function*() {
  // WORKFLOW_BUNDLE (none): the workflow's code built ahead (`bundleWorkflowCode`), for an image without the source.
  const workflowBundle = Option.filter(
    yield* Config.option(Config.String("WORKFLOW_BUNDLE")),
    (path) => path.trim() !== "" // a templated deployment often sets it empty: that is not set
  )
  // HEALTH_PORT (none): a port for /livez and /readyz, for the probes of a deployment.
  const health = new WorkerHealth()
  const healthPort = yield* Config.option(Config.Number("HEALTH_PORT"))
  if (Option.isSome(healthPort)) {
    yield* Effect.acquireRelease(
      Effect.promise(() => serveHealth(health, healthPort.value)),
      (server) => Effect.callback<void>((resume) => void server.close(() => resume(Effect.void)))
    )
    yield* Effect.logInfo(`health on :${healthPort.value}`)
  }
  const api: ControlApi = {
    apiUrl: yield* Config.String("CONTROL_API_URL").pipe(Config.withDefault("http://localhost:8787")),
    ingestToken: Redacted.value(
      yield* Config.Redacted("INGEST_TOKEN").pipe(Config.withDefault(Redacted.make("dev-ingest")))
    ),
    tenant: yield* Config.String("TENANT").pipe(Config.withDefault("acme"))
  }
  const secrets = yield* secretsProvider()
  const work = yield* workOf(api.tenant, temporalCredential(secrets))
  const agentsDir = yield* Config.option(Config.String("AGENTS_DIR"))
  const tenantsDir = Option.orElse(
    yield* Config.option(Config.String("TENANTS_DIR")),
    () => Option.isSome(agentsDir) ? Option.none() : Option.some(tenantsRoot)
  )
  const internal = yield* Config.String("REST_INTERNAL_HOSTS").pipe(Config.withDefault(""))
  const internalHosts = new Set(internal.split(",").map((h) => h.trim()).filter(Boolean))
  const allowPlaintext = (yield* Config.Literals(["on", "off"], "DB_ALLOW_PLAINTEXT").pipe(
    Config.withDefault("off")
  )) === "on"
  // WORKER_STEPS (100): how many model and tool calls this worker makes at once, for all its runs together.
  const steps = yield* Config.Number("WORKER_STEPS").pipe(Config.withDefault(100))
  if (!Number.isInteger(steps) || steps < 1) {
    return yield* Effect.fail(new BadSetting({ message: "WORKER_STEPS must be a whole number, 1 or more" }))
  }
  const host = Option.getOrUndefined(
    Option.filter(yield* Config.option(Config.String("HOST_NAME")), (name) => name.trim() !== "")
  )
  const local = yield* localCatalogs(api.tenant, tenantsDir)

  const folder = yield* configProvider({
    documents: {},
    folders: {
      agents: Option.getOrElse(agentsDir, () => new URL("../../../agents/specs", import.meta.url).pathname),
      ...(Option.isSome(tenantsDir) ? { tenants: tenantsDir.value } : {})
    }
  })
  // A bad file at startup stops the worker; later, while someone edits one, the last good set is served.
  const goodFiles = yield* Ref.make(yield* loadSpecs(folder, api.tenant))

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
  const files = loadSpecs(folder, api.tenant).pipe(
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
  const look = Effect.flatMap(files, (now) => lookNow(api, now, local, host)).pipe(Effect.option)

  /** Waits until the control API says what there is to serve, if only nothing: the worker may start before it. */
  const untilKnown = Effect.gen(function*() {
    while (true) {
      const now = yield* look
      if (Option.isSome(now)) return now.value
      yield* tell("cannot reach the control API; waiting")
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

  /** What this worker calls itself when it announces its agents. */
  const worker = randomUUID()
  /** Since when this worker serves each agent as it is now. Kept while it starts again for a change of another. */
  const versions = new Map<string, { readonly version: string; readonly since: number }>()
  const servedSince = (id: string, registration: unknown) =>
    Effect.map(elapsedMs, (now) => {
      const version = canonicalHash(registration)
      const known = versions.get(id)
      if (known?.version === version) return known.since
      versions.set(id, { version, since: now })
      return now
    })

  /**
   * Serves these agents until one that was left out can be served. With none at all it still takes its tenant's work: a
   * run whose agent is gone has to end, and a person has to be able to stop it, and only a worker does either.
   */
  const serve = (now: Look) =>
    Effect.scoped(Effect.gen(function*() {
      yield* Effect.addFinalizer(() => Effect.sync(() => health.reset()))
      // Each source on its own: one that cannot be served (a hosted server whose key is not bound) leaves out only
      // the agents that need it, and is tried again shortly. The others are served meanwhile. A catalog server that
      // is merely down is served: it connects at its first call, and its calls fail until it answers.
      const options = { ...api, secrets, internalHosts, allowPlaintext, host }
      // Only the tools agents name: two sources may offer one no agent uses, and only one offers each that is named.
      const named = new Set(now.ready.flatMap((s) => s.tools))
      const unreachable: Offer[] = []
      let catalog: ToolCatalog = {}
      for (const offer of now.needed) {
        const served = yield* serveOffer(offer, options).pipe(
          Effect.tapError((e) => Effect.logWarning(`${offer.kind} ${offer.id} cannot be served now: ${e._tag}`)),
          Effect.option
        )
        if (Option.isNone(served)) unreachable.push(offer)
        else {
          const used = Object.entries(served.value).filter(([name]) => named.has(name))
          catalog = yield* mergeCatalogs(catalog, Object.fromEntries(used))
        }
      }
      const reached: AgentSpec[] = []
      for (const spec of now.ready) {
        const missing = Object.keys(versionsFor(spec, now.needed)).filter((id) => unreachable.some((o) => o.id === id))
        if (missing.length === 0) reached.push(spec)
        else yield* Effect.logWarning(`not serving ${spec.id} for now: ${missing.join(", ")} cannot be served`)
      }
      // A member left out just now takes its lead with it.
      const { served: ready, left } = withWholeTeams(reached, now.ready)
      for (const l of left) yield* Effect.logWarning(`not serving ${l.agent} for now: ${l.reason}`)
      // What could not be served is tried again every 30 s, on its own: serving starts again only once one of them can
      // be, so the agents being served are not restarted meanwhile.
      const reachable = Effect.gen(function*() {
        while (true) {
          yield* Effect.sleep("30 seconds")
          for (const offer of unreachable) {
            if (Option.isSome(yield* Effect.option(Effect.scoped(serveOffer(offer, options))))) return
          }
        }
      })
      const retry = unreachable.length > 0 ? reachable : Effect.never
      health.leavesOut(unreachable.length)
      const registry = new AgentRegistry()
      const registrations = []
      for (const spec of ready) {
        const { declaration, impls } = yield* compileSpec(spec, catalog)
        // The versions of the sources its tools come from: every run records them and is held to them.
        const served = { ...declaration, integrations: versionsFor(spec, now.needed) }
        yield* registry.add(served, impls)
        const source = now.fromConsole.has(spec.id) ? { source: "console" as const } : {}
        registrations.push({ ...served, ...source, spec, tenant: api.tenant })
      }
      const skills = now.needed.flatMap((o) => o.kind === "skill" ? [o.skill] : [])
      const peerOffers = now.needed.flatMap((o) => o.kind === "peer" ? [o] : [])
      const asked = peerOffers.map((o) => o.peer)
      const services = runtimeLayer({
        peers: a2aPeers(peerOffers, secrets, internalHosts),
        tenant: api.tenant,
        registry,
        policy: CedarPolicyLive,
        limits: controlApiLimits(api.apiUrl, api.ingestToken),
        brain: Option.isSome(boxUrl)
          ? BoxBrain(ready, catalog, { url: boxUrl.value, defaultProvider, skills, peers: asked })
          : LlmBrain(ready, catalog, { skills, peers: asked }).pipe(
            Layer.provide(Layer.succeed(ModelGateway, gateway))
          ),
        reporter: reporterLayerFromPromises(httpReporter(api.apiUrl, api.ingestToken))
      })
      health.expect(registrations.map((r) => r.id))
      for (const registration of registrations) {
        yield* Effect.forkScoped(
          keepAgentRegistered(
            (signal, servedForMs) =>
              postAgentRegistration(
                api.apiUrl,
                api.ingestToken,
                { ...registration, servedForMs, worker },
                fetch,
                signal
              ),
            {
              since: yield* servedSince(registration.id, registration),
              report: (ok) => health.isRegistered(registration.id, ok)
            }
          ).pipe(Effect.annotateLogs({ agent: registration.id }))
        )
      }
      const where = Option.isSome(boxUrl) ? `, model steps in the box at ${boxUrl.value.origin}` : ""
      yield* Effect.logInfo(
        `serving ${registrations.map((r) => r.id).join(", ") || "no agent"} for ${api.tenant}${where}`
      )
      return yield* Effect.raceFirst(
        runWorker({
          layer: Layer.merge(services, TelemetryLive("agent-worker")),
          ...work,
          steps,
          tryOperation: tryOperation({ ...api, secrets, internalHosts }),
          readCard: readCard({ tenant: api.tenant, secrets, internalHosts }),
          onPolling: health.isPolling,
          onAccess: health.isAnswered,
          ...(Option.isSome(workflowBundle) ? { workflowBundle: workflowBundle.value } : {}),
          // Starting again for a new agent must not cancel a call under way for another. As long as a model call may
          // take.
          drainTime: "2 minutes"
        }),
        retry
      )
    }))

  while (true) {
    const now = yield* untilKnown
    yield* tell(notServed(now))
    yield* Effect.raceFirst(serve(now), untilChanged(now.version))
    yield* Effect.logInfo("agents or the sources of their tools changed, or one is tried again: starting again")
  }
}))
