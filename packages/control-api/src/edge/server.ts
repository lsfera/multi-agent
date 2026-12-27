import { secretsProvider, temporalCredential } from "@agent-platform/arc-config"
import { connectionTo, isNamespacePerTenant, temporalAccess, tenantNamespace } from "@agent-platform/arc-runtime"
import { TelemetryLive } from "@agent-platform/telemetry"
import { serve } from "@hono/node-server"
import { Cause, Clock, Config, Effect, Exit, Fiber, Option, Redacted, Schedule } from "effect"
import { readFile } from "node:fs/promises"
import { authMode, demoUsers, DevAuthenticator, installationGroup, listenHost, NoSignIn } from "../domain/auth"
import { Unavailable } from "../domain/errors"
import { tenantId } from "../domain/ids"
import { poolQueryable } from "../store/migrations"
import { PostgresStore } from "../store/postgres"
import { MemoryStore, seedDemo, type Store } from "../store/store"
import { createApp, type Deps } from "./app"
import { chatChannels } from "./channel"
import { RecordingController, requireGuarded, type RunController, temporalControllerScoped } from "./controller"
import type { ChangeBus } from "./events"
import { createHookApp } from "./hooks"
import { migrateOnly } from "./migrate"
import { directoryMapping, discover, groupsMapping, OidcAuthenticator } from "./oidc"
import { PgChangeBus } from "./pg-bus"
import { isProduction, requireProduction } from "./production"
import { MissingServiceTokens, resolveServiceTokens } from "./service-tokens"
import { databasePool, deployedContent } from "./setup"
import { dispatchOnWake, Wake } from "./wake"

/**
 * How long a connection may be idle between requests: longer than any gateway or balancer in front keeps it (60 s), so that
 * those close it and never the API. If the API did, a request that comes just then would be lost with its connection, and the
 * gateway would leave this API out for some seconds. A gateway held up for a moment loses several at once, of every API.
 */
const IDLE_MS = 75_000

/** Listens until the scope ends, then for as long as the requests under way take. */
const listening = (options: Pick<Parameters<typeof serve>[0], "fetch" | "port" | "hostname">) =>
  Effect.acquireRelease(
    Effect.sync(() => serve({ ...options, serverOptions: { keepAliveTimeout: IDLE_MS } })),
    (server) =>
      Effect.callback<void>((resume) => {
        // Closing ends the connections that are idle now. One that becomes idle after its last answer would hold up the end for
        // as long as it may be idle.
        const idle = setInterval(() => "closeIdleConnections" in server && server.closeIdleConnections(), 100)
        server.close(() => {
          clearInterval(idle)
          resume(Effect.void)
        })
      })
  )

// The control API's process, in development and in production alike: what it runs on (memory or Postgres, dev login or
// OIDC, Temporal or none) comes from its settings, and requireProduction refuses the development ones with OIDC on.
// Every resource is acquired in a scope, so SIGTERM/SIGINT releases them in reverse order (HTTP server first,
// then the app runtime, then the Temporal connection).
const main = Effect.scoped(Effect.gen(function*() {
  const port = yield* Config.Number("PORT").pipe(Config.withDefault(8787))
  const listenSetting = Option.getOrUndefined(yield* Config.option(Config.String("API_HOST")))
  const authSecret = yield* Config.Redacted("DEV_AUTH_SECRET").pipe(
    Config.withDefault(Redacted.make("dev-only-secret"))
  )
  // OIDC when OIDC_ISSUER is set (then dev login is not mounted at all); dev auth only with AUTH_MODE=dev.
  const issuer = yield* Config.option(Config.String("OIDC_ISSUER"))
  const signIn = authMode({
    issuer: Option.isSome(issuer),
    mode: Option.getOrUndefined(yield* Config.option(Config.String("AUTH_MODE")))
  })
  if (signIn instanceof NoSignIn) return yield* Effect.fail(signIn)
  // With OIDC the service tokens must be set, and the server refuses to start without them: the dev defaults are public.
  const tokens = resolveServiceTokens({
    oidc: Option.isSome(issuer),
    ingest: Option.map(yield* Config.option(Config.Redacted("INGEST_TOKEN")), Redacted.value),
    ingestTokens: Option.map(yield* Config.option(Config.Redacted("INGEST_TOKENS")), Redacted.value),
    installer: Option.map(yield* Config.option(Config.Redacted("INSTALLER_TOKEN")), Redacted.value),
    installerTokens: Option.map(yield* Config.option(Config.Redacted("INSTALLER_TOKENS")), Redacted.value)
  })
  if (tokens instanceof MissingServiceTokens) return yield* Effect.fail(tokens)
  const secrets = yield* secretsProvider()
  const temporal = yield* Config.option(Config.String("TEMPORAL_ADDRESS"))
  // TEMPORAL_TLS, TEMPORAL_TLS_CA and the secret `temporal` (docs/temporal-access-plan.md).
  const access = yield* temporalAccess(temporalCredential(secrets))
  const namespaces = yield* Config.String("TEMPORAL_NAMESPACE").pipe(Config.withDefault("default"))
  // Where the console sends a reader for a run's trace, for example http://localhost:16686 (Jaeger).
  const traceUi = yield* Config.option(Config.URL("TRACE_UI_URL"))
  // Where people open the console: a message in a chat channel leads there (scopes.json, `approvalsChannel`).
  const consoleUrl = yield* Config.option(Config.URL("CONSOLE_URL"))

  // DATABASE_URL selects Postgres (schema created at startup); otherwise the in-memory store, empty unless
  // SAMPLE_DATA=on asks for the sample runs and approval the browser tests read. They have no workflow behind them.
  const databaseUrl = yield* Config.option(Config.Redacted("DATABASE_URL"))
  const sampleData = yield* Config.Literals(["on", "off"], "SAMPLE_DATA").pipe(Config.withDefault("off"))
  // With OIDC this is a deployment: no memory store, no recording controller and no Temporal that takes anyone's call.
  const production = isProduction({ oidc: Option.isSome(issuer), sample: sampleData === "on" })
  const { apiKey } = yield* connectionTo(access)
  const notProduction = requireProduction({
    oidc: Option.isSome(issuer),
    sample: sampleData === "on",
    database: Option.isSome(databaseUrl),
    temporal: Option.isSome(temporal),
    namespaces: isNamespacePerTenant(namespaces),
    credential: apiKey !== undefined,
    tls: access.tls !== "off" // unset, it goes with the credential
  })
  if (notProduction) return yield* Effect.fail(notProduction)
  const { store, changes }: { store: Store; changes: ChangeBus | undefined } = yield* Option.match(databaseUrl, {
    onNone: () =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        const m = new MemoryStore()
        if (sampleData === "on") seedDemo(m, now)
        return { store: m, changes: undefined }
      }),
    onSome: (url) => Effect.gen(function*() {
      const poolMax = yield* Config.Number("DATABASE_POOL_MAX").pipe(Config.withDefault(10))
      const pool = yield* databasePool(url, poolMax)
      const pgStore = new PostgresStore(poolQueryable(pool), Math.max(1, Math.floor(poolMax / 2)))
      // MIGRATE=off: the schema was made once by a job of its own (MIGRATE=only), so no instance changes it; each only checks.
      const migrateMode = yield* Config.Literals(["on", "off"], "MIGRATE").pipe(Config.withDefault("on"))
      yield* migrateMode === "on" ? pgStore.ensureSchema() : pgStore.requireMigrated()
      // Live updates reach the console on every API instance. LISTEN needs a direct connection, which a
      // transaction-mode pooler in front of DATABASE_URL does not give: DATABASE_URL_LISTEN names one.
      const listenUrl = yield* Config.Redacted("DATABASE_URL_LISTEN").pipe(Config.withDefault(url))
      const bus = yield* Effect.acquireRelease(
        Effect.sync(() =>
          new PgChangeBus({
            listenUrl: Redacted.value(listenUrl),
            query: (text, params) => pool.query(text, params),
            onProblem: (what, cause) => Effect.runFork(Effect.logWarning(what, cause))
          })
        ),
        (b) => Effect.promise(() => b.close())
      )
      yield* Effect.tryPromise({ try: () => bus.start(), catch: (cause) => new Unavailable({ cause }) })
      return { store: pgStore as Store, changes: bus as ChangeBus | undefined }
    })
  })
  const auth: Pick<Deps, "auth" | "devAuth" | "oidc"> = yield* Option.match(issuer, {
    onNone: () => {
      // Said again here, so that no issuer alone never mounts the demo accounts.
      if (signIn !== "dev") return Effect.die(new Error("development login was not asked for"))
      const devAuth = new DevAuthenticator(Redacted.value(authSecret), demoUsers)
      return Effect.succeed({ auth: devAuth, devAuth })
    },
    onSome: (iss) => Effect.gen(function*() {
      const clientId = yield* Config.String("OIDC_CLIENT_ID")
      const userClaim = yield* Config.String("OIDC_USER_CLAIM").pipe(Config.withDefault("email"))
      const directoryFile = yield* Config.option(Config.String("OIDC_DIRECTORY_FILE"))
      const operators = installationGroup(
        Option.getOrUndefined(yield* Config.option(Config.String("INSTALLATION_GROUP")))
      )
      if (operators instanceof NoSignIn) return yield* Effect.fail(operators)
      const found = yield* discover(iss)
      const jwksUri = yield* Config.String("OIDC_JWKS_URI").pipe(Config.withDefault(found.jwks_uri)) // override when the server reaches the IdP by another name
      if (Option.isSome(directoryFile)) {
        yield* Effect.logWarning(
          "OIDC_DIRECTORY_FILE is set: tenants and roles come from this local file, not from the identity provider's groups. Development only."
        )
      }
      const mapping = yield* Option.match(directoryFile, {
        onNone: () => Effect.succeed(groupsMapping(userClaim, operators)),
        onSome: (file) =>
          Effect.tryPromise({
            try: async () => JSON.parse(await readFile(file, "utf8")) as unknown,
            catch: (cause) => new Unavailable({ cause })
          })
            .pipe(Effect.flatMap((raw) => directoryMapping(raw, userClaim, operators)))
      })
      return {
        auth: new OidcAuthenticator({ issuer: iss, clientId, jwksUri, mapping }),
        oidc: { clientId, authorizationEndpoint: found.authorization_endpoint, tokenEndpoint: found.token_endpoint }
      }
    })
  })
  // Jobs live in git. `app.ready()` makes Temporal's schedules match the admitted ones before we accept traffic. It stops
  // startup when none could be checked; a tenant whose own could not is tried again below.
  const { jobs, scopes, ...catalogs } = yield* deployedContent(secrets)
  // Where each tenant has a Temporal namespace (TEMPORAL_NAMESPACE with {tenant}), those of scopes.json do.
  const tenants = Object.keys(scopes.tenants).map(tenantId)
  // Found out here, and not when the first approval waits.
  for (const [tenant, { approvalsChannel }] of Object.entries(scopes.tenants)) {
    if (approvalsChannel === undefined || (yield* secrets.get(approvalsChannel)).length > 0) continue
    yield* Effect.logWarning(`nobody is told of the approvals of ${tenant}: the secret ${approvalsChannel} is not set`)
  }
  const controller: RunController = yield* Option.match(temporal, {
    onNone: () => Effect.succeed<RunController>(new RecordingController()),
    onSome: () =>
      Effect.gen(function*() {
        if (production) yield* requireGuarded(access, tenantNamespace(namespaces, tenants[0] ?? "none"))
        return yield* temporalControllerScoped(access, tenants)
      })
  })

  const wake = yield* Wake.make
  // A write on another instance nudges this one's dispatcher, and a write here nudges theirs.
  if (changes?.nudge && changes.onNudge) {
    wake.relayTo(() => changes.nudge?.())
    changes.onNudge(() => wake.signal())
  }
  const app = yield* Effect.acquireRelease(
    Effect.sync(() =>
      createApp({
        store,
        ...(changes ? { changes } : {}),
        wake,
        ...auth,
        controller,
        jobs,
        scopes,
        ...catalogs,
        ...(tokens.installer === undefined ? {} : { installerToken: tokens.installer }),
        installerTokens: tokens.installerTokens,
        ...(tokens.ingest === undefined ? {} : { ingestToken: tokens.ingest }),
        ingestTokens: tokens.ingestTokens,
        ...(Option.isSome(traceUi) && ["http:", "https:"].includes(traceUi.value.protocol)
          ? { traceUiUrl: traceUi.value.href }
          : {}),
        channels: chatChannels(secrets),
        ...(Option.isSome(consoleUrl) ? { consoleUrl: consoleUrl.value.href } : {}),
        telemetry: TelemetryLive("agent-control-api")
      })
    ),
    (a) => Effect.promise(() => a.dispose().catch(() => {}))
  )
  yield* Effect.tryPromise({ try: () => app.ready(), catch: (cause) => new Unavailable({ cause }) }) // a bad policy or config fails here, before we accept traffic
  // Stopping: first say so (readiness fails, the live streams end), give the load balancer time to stop sending, and only
  // then close the servers. Set before any server listens, so no signal can find a listener without it; the signal
  // handler below runs it (a finalizer would run after the servers, or leave a window before it is registered).
  const drainSeconds = yield* Config.Number("DRAIN_SECONDS").pipe(Config.withDefault(0))
  drain = async () => {
    app.drain()
    console.log(`stopping: not ready, live streams ended, closing in ${drainSeconds} s`)
    if (drainSeconds > 0) await new Promise((r) => setTimeout(r, drainSeconds * 1000))
  }

  yield* listening({ fetch: app.fetch, port, hostname: listenHost(signIn, listenSetting) })
  // Push hooks (docs/job-input-modes.md) run on their own port so they can be exposed, scaled and throttled apart from the console API.
  // Hook-started runs go through the app's store so the console gets live updates. Always on: a job made in the
  // console may get a hook at any time; a hook of a job that is not admitted answers 404.
  {
    const hookPort = yield* Config.Number("HOOK_PORT").pipe(Config.withDefault(8788))
    const hooks = createHookApp({
      jobs,
      scopes,
      ...catalogs,
      store: app.store,
      controller,
      secrets,
      run: app.run,
      health: app.health,
      a2a: {
        api: app.runApi,
        publicUrl: Option.getOrUndefined(yield* Config.option(Config.String("A2A_PUBLIC_URL")))
      }
    })
    yield* listening({ fetch: hooks.fetch, port: hookPort })
    yield* Effect.logInfo(`webhook ingress on :${hookPort}`)
  }
  // What an outage left undone is picked up here, at startup and then again and again.
  // Each sweep is run by one instance at a time: the one that holds its lock this tick (the others skip it, and take
  // over when it stops, since the lock goes with its connection). Sweeps are idempotent, so a hand-over is harmless.
  const oneAtATime = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
    store.withLockIfFree(`sweep:${what}`, effect)
  const again = (what: string, run: () => Promise<void>, every: "10 seconds" | "1 minute") =>
    oneAtATime(what, Effect.tryPromise({ try: run, catch: (cause) => new Unavailable({ cause }) })).pipe(
      Effect.catch((e) => Effect.logWarning(`${what} failed`, e)),
      Effect.repeat(Schedule.spaced(every)),
      Effect.forkScoped
    )
  // Decisions: the request that decides tells the run itself, so this is for one that could not (Temporal down) and
  // runs on a timer only: a nudge would race the request's own delivery.
  yield* again("delivering decisions", () => app.sweep(), "10 seconds")
  // Events are delivered when a write nudges the dispatcher, and at the latest every 10 s: what a nudge did not
  // announce (another instance wrote, a delivery failed and waits for its back-off) is found by the timer.
  yield* dispatchOnWake(
    wake,
    "10 seconds",
    oneAtATime(
      "delivering events",
      Effect.tryPromise({ try: () => app.deliverEvents(), catch: (cause) => new Unavailable({ cause }) })
    )
  ).pipe(Effect.forkScoped)
  // On a round of its own, as a channel may take its time, and not on a nudge: what a team of agents asks for within a few
  // seconds is one message.
  yield* again("telling of approvals", () => app.tellOfApprovals(), "10 seconds")
  // Which tenants are owed a check is known to each instance alone, so each tries its own (the check itself is locked).
  yield* Effect.tryPromise({ try: () => app.retrySchedules(), catch: (cause) => new Unavailable({ cause }) }).pipe(
    Effect.catch((e) => Effect.logWarning("checking schedules again failed", e)),
    Effect.repeat(Schedule.spaced("1 minute")),
    Effect.forkScoped
  )
  // A place is given to the next run when a report frees it. This is for what no report said: a run closed as lost, a
  // limit raised, an API that stopped in between.
  yield* again("giving out turns", () => app.giveTurns(), "10 seconds")
  // Every instance measures, as each exports its own numbers: they are the same.
  yield* Effect.tryPromise({ try: () => app.measure(), catch: (cause) => new Unavailable({ cause }) }).pipe(
    Effect.catch((e) => Effect.logWarning("the runs at work and the parked events were not counted", e)),
    Effect.repeat(Schedule.spaced("15 seconds")),
    Effect.forkScoped
  )
  yield* again("pruning events", () => app.pruneEvents(), "1 minute")
  yield* again("counting ended runs", () => app.countEndedRuns().then(() => undefined), "10 seconds")
  // Asks Temporal about each run still going, so less often.
  // The sample runs have no workflow behind them, and would all be closed.
  if (sampleData === "off") yield* again("reconciling runs", () => app.reconcileRuns(), "1 minute")
  yield* Effect.logInfo(
    `control api on :${port} (${signIn === "oidc" ? "oidc" : "dev auth"}, ${
      Option.isSome(databaseUrl) ? "postgres" : "in-memory store"
    }, ${Option.isSome(temporal) ? "temporal" : "recording controller"})`
  )
  return yield* Effect.never
}))

// The edge: run the program, and turn termination signals into fiber interruption so finalizers run.
let drain: (() => Promise<void>) | undefined
// MIGRATE=only is the migration job: it applies the migrations and ends, serving nothing (edge/migrate.ts).
const fiber = Effect.runFork(process.env.MIGRATE === "only" ? migrateOnly : main)
let stopping = false
const stop = () => Effect.runPromise(Fiber.interrupt(fiber)).then(() => process.exit(0))
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    // A second signal ends the wait: someone is at the terminal and wants it over.
    if (stopping) return void stop()
    stopping = true
    void (drain?.() ?? Promise.resolve()).then(stop)
  })
}
fiber.addObserver((exit) => {
  if (Exit.isFailure(exit) && !Cause.hasInterrupts(exit.cause)) {
    console.error("control api failed to start", Cause.pretty(exit.cause))
    process.exit(1)
  }
})
