import { CaptureContentFromEnv } from "@agent-platform/arc-runtime"
import { Cedar, CedarLive } from "@agent-platform/cedar"
import {
  ApprovalIdSchema,
  ApprovalStatusSchema,
  JobIdSchema,
  RunIdSchema,
  type TenantId,
  TenantIdSchema
} from "@agent-platform/contracts"
import { Clock, type Duration, Effect, Layer, ManagedRuntime, Schema } from "effect"
import type { Context, MiddlewareHandler } from "hono"
import { Hono } from "hono"
import { bodyLimit } from "hono/body-limit"
import { routePath } from "hono/route"
import { streamSSE } from "hono/streaming"
import { createHash, timingSafeEqual } from "node:crypto"
import type { DataSourceCatalog } from "../catalog/data-sources"
import type { PackCatalog } from "../catalog/packs"
import type { PeerCatalog } from "../catalog/peers"
import type { PluginCatalog } from "../catalog/plugins"
import type { SkillCatalog } from "../catalog/skills"
import type { Authenticator, DevAuthenticator } from "../domain/auth"
import { type ApiError, BadRequest, NotFound, statusOf } from "../domain/errors"
import type { Job } from "../domain/jobs"
import type { Scopes } from "../domain/scopes"
import type { User } from "../domain/types"
import * as svc from "../service"
import * as definitions from "../service/definitions"
import * as integrations from "../service/integrations"
import * as packs from "../service/packs"
import * as remoteAgents from "../service/peers"
import { withAuditLog } from "../store/audit-log"
import type { Store } from "../store/store"
import type { RunController } from "./controller"
import { type ChangeBus, ChangeHub, withChangeEvents } from "./events"
import { createHealth } from "./health"
import { type Wake, withWake } from "./wake"

const limit = (maxSize: number, error: string) => bodyLimit({ maxSize, onError: (c) => c.json({ error }, 413) })
const formLimit = limit(64 * 1024, "too large")
/** The large things the console sends: an OpenAPI document, and a pack as a file. */
const documentLimit = limit(1024 * 1024, "the document is larger than 1 MiB")
const LARGE_ROUTES: ReadonlyMap<string, ReturnType<typeof limit>> = new Map([
  ["/api/integrations", documentLimit],
  ["/api/integrations/preview", documentLimit],
  ["/api/packs", limit(1024 * 1024, "the file is larger than 1 MiB")]
])
/** The limit for one request: an integration changed under its name brings its document too, or none. */
const bodyLimitOf = (method: string, path: string) =>
  LARGE_ROUTES.get(path) ??
    (method === "PUT" && /^\/api\/integrations\/[^/]+$/.test(path) ? documentLimit : formLimit)
/** What a run under way may still need of a person while its tenant is being moved elsewhere. Anything else is a read. */
const WHILE_PAUSED: ReadonlySet<string> = new Set([
  "/api/approvals/:id/decision",
  "/api/runs/:id/end",
  "/api/runs/:id/kill",
  "/api/runs/:id/messages"
])
/** What the platform's own services report: a step's record holds its prompts and results. */
const reportLimit = limit(16 * 1024 * 1024, "too large")

export interface Deps {
  store: Store
  /** Where live updates are said and heard. Absent: in this process only; several API instances need `PgChangeBus`. */
  changes?: ChangeBus
  /** Nudged by a write that leaves something to deliver (edge/wake.ts). Absent: only the dispatcher's timer finds it. */
  wake?: Wake
  /** Who is told what happened (domain/events.ts). Absent: the log. */
  eventHandlers?: ReadonlyArray<svc.EventHandler>
  auth: Authenticator
  controller: RunController
  /** Present only in dev: enables POST /auth/dev-login. */
  devAuth?: DevAuthenticator
  /** Present when the console signs in through OpenID Connect (the console runs the code + PKCE flow itself). */
  oidc?: { clientId: string; authorizationEndpoint: string; tokenEndpoint: string }
  /** Jobs loaded from git (see jobs.ts). The server also makes the Temporal schedules match them at startup. */
  jobs?: readonly Job[]
  /** Levels, teams and permitted secret names (config/scopes.json). Without it nothing can be bound. */
  scopes?: Scopes
  /** The MCP server catalog, when this deployment has one. */
  plugins?: PluginCatalog
  /** The data sources in git (db-catalog). Without it no tenant has one. */
  dataSources?: DataSourceCatalog
  skills?: SkillCatalog
  /** The peers in git (peer-catalog). Without it no tenant has one. */
  peers?: PeerCatalog
  /** The agent packs in git (packs). Without it there is none to install. */
  packs?: PackCatalog
  /** One credential for an installer that serves every tenant: development only, as `ingestToken` is. */
  installerToken?: string
  /** A credential per tenant, for the installers of that tenant's worker machines: they alone read and report installs. */
  installerTokens?: Readonly<Record<string, string>>
  /** One credential for every tenant's workers: development only. A deployment gives each tenant its own (below). */
  ingestToken?: string
  /** A credential per tenant, for that tenant's workers: what one reports or reads is that tenant's, nothing else. */
  ingestTokens?: Readonly<Record<string, string>>
  /** Where a tenant's chat channel is told that approvals wait. Absent: nobody is told. */
  channels?: svc.Channels
  /** Where people open the console, for a message that leads there. */
  consoleUrl?: string
  /** Where a person opens a trace (a Jaeger address). Absent: the run view shows the trace id only. */
  traceUiUrl?: string
  /** Cedar evaluation. Defaults to the repo policies (POLICY_DIR overrides); tests may supply another. */
  cedar?: Layer.Layer<Cedar, unknown>
  /** How long a person's pause or resume waits for its turn. Absent: 20 s (`PauseWaitLimit`); a test shortens it. */
  pauseWaitLimit?: Duration.Input
  /** Telemetry export (spans, logs). Built with the app's runtime and flushed on dispose. */
  telemetry?: Layer.Layer<any, unknown> // provides services we never read (the exporter flusher), hence any
}

const DevLoginBody = Schema.Struct({ userId: Schema.String })
const decodeDevLogin = Schema.decodeUnknownOption(DevLoginBody)
const decodeStatusQuery = Schema.decodeUnknownEffect(Schema.UndefinedOr(ApprovalStatusSchema))

type Env = { Variables: Record<string, never> }

/** Constant-time comparison of two secrets of any length (both are hashed first, so lengths do not leak). */
const sameSecret = (given: string | undefined, expected: string) =>
  given !== undefined &&
  timingSafeEqual(createHash("sha256").update(given).digest(), createHash("sha256").update(expected).digest())

export function createApp(rawDeps: Deps) {
  // Writes through the app's store notify live subscribers. Writes that bypass the app (an in-process reporter) do not.
  const hub: ChangeBus = rawDeps.changes ?? new ChangeHub()
  const woken = withAuditLog(withChangeEvents(rawDeps.store, hub))
  const deps: Deps = { ...rawDeps, store: rawDeps.wake ? withWake(woken, rawDeps.wake) : woken }
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      svc.apiLayer({ ...deps, cedar: deps.cedar ?? CedarLive }),
      deps.telemetry ?? Layer.empty,
      CaptureContentFromEnv
    )
  )
  const app = new Hono<Env>()
  const health = createHealth({ store: deps.store, controller: deps.controller })
  health.mount(app)
  /** Open live-update streams, so a stopping instance can end them (the console reconnects to another). */
  const streams = new Set<() => void>()

  // The edge: the only place Effects run. Typed failures become status codes; defects become a bare 500.
  /** What the program gives, or the status and the words it failed with. */
  const answer = <A>(c: Context, program: Effect.Effect<A, ApiError, svc.ApiServices>) =>
    runtime.runPromise(program.pipe(
      Effect.map((value) => ({ ok: true as const, value })),
      Effect.tapError((e) =>
        e._tag === "Unavailable" ? Effect.logError("backing system failed", e.cause) : Effect.void
      ),
      Effect.catch((e) => Effect.succeed({ ok: false as const, ...statusOf(e) })),
      Effect.tapDefect((d) => Effect.logError("unexpected defect", d)),
      Effect.catchDefect(() => Effect.succeed({ ok: false as const, status: 500 as const, error: "internal error" })),
      Effect.tap((r) => Effect.annotateCurrentSpan({ "http.response.status_code": r.ok ? 200 : r.status })),
      Effect.withSpan("http.request", { attributes: { method: c.req.method, route: routePath(c) } })
    ))
  const respond = async <A>(c: Context, program: Effect.Effect<A, ApiError, svc.ApiServices>) => {
    const out = await answer(c, program)
    return out.ok ? c.json(out.value as never) : c.json({ error: out.error }, out.status)
  }
  const json = (c: Context) => c.req.json().catch(() => undefined)
  // A service names its tenant in the query. One that is not a tenant id is a bad request, not an empty answer.
  const tenantQuery = (c: Context) =>
    Schema.decodeUnknownEffect(TenantIdSchema)(c.req.query("tenant")).pipe(
      Effect.mapError(() => new BadRequest({ reason: "invalid tenant" }))
    )

  // Tells the console how to sign in. No secrets here: the OIDC client is public (PKCE).
  app.get("/auth/config", (c) => c.json(deps.oidc ? { mode: "oidc", ...deps.oidc } : { mode: "dev" }))

  app.use("/auth/*", formLimit)
  if (deps.devAuth) {
    const dev = deps.devAuth
    app.get("/auth/dev-users", (c) => c.json(dev.listUsers()))
    app.post("/auth/dev-login", async (c) => {
      const body = decodeDevLogin(await json(c))
      if (body._tag === "None") return c.json({ error: "invalid body" }, 400)
      const token = dev.issue(body.value.userId, await runtime.runPromise(Clock.currentTimeMillis))
      return token ? c.json({ token }) : c.json({ error: "unknown user" }, 401)
    })
  }

  // Internal ingest: the platform's own services report runs, approvals and audit entries. Not for the console.
  // The credential says whose worker this is: `scope` is its tenant, or unset for the one development credential.
  type Scoped = { Variables: { scope: string | undefined } }
  const byCredential =
    (
      header: string,
      tokens: Readonly<Record<string, string>> = {},
      anyTenant?: string
    ): MiddlewareHandler<Scoped> =>
    async (c, next) => {
      const given = c.req.header(header)
      const tenant = Object.entries(tokens).find(([, token]) => sameSecret(given, token))?.[0]
      if (tenant === undefined && !(anyTenant && sameSecret(given, anyTenant))) {
        return c.json({ error: "forbidden" }, 403)
      }
      c.set("scope", tenant)
      await next()
    }
  const ingest = new Hono<Scoped>()
  ingest.use("*", byCredential("x-ingest-token", deps.ingestTokens, deps.ingestToken))
  ingest.use("*", reportLimit) // after the credential: nobody else has a body read
  // What a worker reports names a tenant or a run; the credential's tenant must be that one.
  const reportsTenant = <A>(
    c: Context<Scoped>,
    body: unknown,
    program: Effect.Effect<A, ApiError, svc.ApiServices>
  ) => respond(c, Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), Effect.as(program, { ok: true })))
  const reportsRun = <A>(
    c: Context<Scoped>,
    body: unknown,
    program: Effect.Effect<A, ApiError, svc.ApiServices>
  ) => respond(c, Effect.andThen(svc.bodyWithinRun(c.get("scope"), body), Effect.as(program, { ok: true })))
  // What a worker reads names its tenant in the query, and it is the credential's.
  const readsTenant = <A>(
    c: Context<Scoped>,
    read: (tenant: TenantId) => Effect.Effect<A, ApiError, svc.ApiServices>
  ) =>
    respond(
      c,
      Effect.flatMap(tenantQuery(c), (tenant) => Effect.andThen(svc.withinTenant(c.get("scope"), tenant), read(tenant)))
    )
  ingest.post("/agents", async (c) => {
    const body = await json(c)
    return respond(c, Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), svc.ingestAgent(body)))
  })
  ingest.post("/runs", async (c) => {
    const body = await json(c)
    return reportsTenant(c, body, svc.ingestRun(c.get("scope"), body))
  })
  ingest.post("/runs/turn", async (c) => {
    const body = await json(c)
    return respond(
      c,
      Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), svc.takeTurn(c.get("scope"), body))
    )
  })
  ingest.post("/approvals", async (c) => {
    const body = await json(c)
    return reportsTenant(c, body, svc.ingestApproval(body))
  })
  ingest.post("/audit", async (c) => {
    const body = await json(c)
    return reportsRun(c, body, svc.ingestAudit(body))
  })
  ingest.post("/events", async (c) => {
    const body = await json(c)
    return reportsRun(c, body, svc.ingestEvent(body))
  })
  ingest.post("/writes/claim", async (c) => {
    const body = await json(c)
    return respond(c, Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), svc.claimWrite(body)))
  })
  ingest.post("/writes/done", async (c) => {
    const body = await json(c)
    return reportsTenant(c, body, svc.completeWrite(body))
  })
  ingest.post("/bindings/resolve", async (c) => {
    const body = await json(c)
    return respond(c, Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), svc.resolveBinding(body)))
  })
  ingest.get("/plugins/grants", (c) => readsTenant(c, (tenant) => svc.workerGrants(tenant, c.req.query("host"))))
  ingest.get("/limits", (c) => readsTenant(c, svc.workerLimits))
  ingest.get("/integrations", (c) => readsTenant(c, integrations.workerIntegrations))
  ingest.get("/databases", (c) => readsTenant(c, svc.workerDatabases))
  ingest.get("/skills", (c) => readsTenant(c, svc.workerSkills))
  ingest.get("/peers", (c) => readsTenant(c, svc.workerPeers))
  ingest.get("/definitions/agents", (c) => readsTenant(c, definitions.workerAgentDefinitions))
  app.route("/internal", ingest)

  // An installer has its own credential: what it is told to run is more sensitive than what workers report.
  const installer = new Hono<Scoped>()
  installer.use("*", byCredential("x-installer-token", deps.installerTokens, deps.installerToken))
  installer.use("*", reportLimit)
  installer.get("/grants", (c) => respond(c, svc.installerGrants(c.get("scope"))))
  installer.post("/bindings/resolve", async (c) => {
    const body = await json(c)
    return respond(c, Effect.andThen(svc.bodyWithinTenant(c.get("scope"), body), svc.resolveBinding(body)))
  })
  installer.post("/hosts", async (c) => {
    const body = await json(c)
    return respond(c, svc.installerReport(c.get("scope"), body))
  })
  // Whether the tenant's worker on that machine is to run (apps/installer, workers.ts).
  installer.get("/worker/work", (c) => readsTenant(c, svc.workerHasWork))
  installer.get("/worker/sources", (c) => readsTenant(c, svc.workerSources))
  app.route("/installer", installer)

  // Everything below needs a user; every program asks Cedar. Deny by default.
  const api = new Hono()
  // A body is read before the person is known, so every route has a limit, a new one included.
  api.use("*", (c, next) => bodyLimitOf(c.req.method, c.req.path)(c, next))
  // Whatever is not a read is refused for a tenant that does not work here, a new route included.
  const withUser = <A>(c: Context, f: (u: User) => Effect.Effect<A, ApiError, svc.ApiServices>) =>
    respond(
      c,
      Effect.flatMap(svc.authenticate(c.req.header("authorization")), (u) =>
        c.req.method === "GET"
          ? f(u)
          : Effect.andThen(svc.requireAtWork(u.tenant, WHILE_PAUSED.has(routePath(c))), f(u)))
    )
  // An id in the path is decoded before it reaches a program; one that is not an id names nothing, so it is a 404.
  const withId = <S extends Schema.Decoder<unknown>, A>(
    c: Context,
    schema: S,
    f: (u: User, id: S["Type"]) => Effect.Effect<A, ApiError, svc.ApiServices>
  ) =>
    withUser(c, (u) =>
      Schema.decodeUnknownEffect(schema)(c.req.param("id")).pipe(
        Effect.mapError(() => new NotFound()),
        Effect.flatMap((id) => f(u, id))
      ))

  // Live updates (server-sent events). The console uses fetch, not EventSource, because EventSource cannot send the bearer token.
  api.get("/events", async (c) => {
    // Not known and not to be known now (the provider's keys cannot be read) are two things: the second passes.
    const who = await answer(c, svc.authenticate(c.req.header("authorization")))
    if (!who.ok) return c.json({ error: who.error }, who.status)
    const user = who.value
    if (health.draining) return c.json({ error: "stopping" }, 503) // the console asks again, and another instance answers
    return streamSSE(c, async (stream) => {
      const off = hub.subscribe(user.tenant, (topic) => {
        void stream.writeSSE({ event: "changed", data: topic })
      })
      let ended = false
      const end = () => {
        ended = true
        streams.delete(end)
        off() // at once: nothing is written to a closed stream while the heartbeat's sleep runs out
        void stream.close()
      }
      streams.add(end)
      stream.onAbort(() => {
        ended = true
        off()
      })
      await stream.writeSSE({ event: "ready", data: "" })
      while (!stream.aborted && !ended) {
        await stream.sleep(15_000)
        if (!stream.aborted && !ended) await stream.writeSSE({ event: "ping", data: "" })
      } // heartbeat keeps proxies from closing the stream
      streams.delete(end)
      off()
    })
  })
  api.get("/me", (c) => withUser(c, svc.me))
  api.get(
    "/runs",
    (c) =>
      withUser(c, (u) =>
        c.req.query("open") === "yes"
          ? svc.listOpenRuns(u)
          : svc.runsPageOf({ limit: c.req.query("limit"), before: c.req.query("before") }).pipe(
            Effect.flatMap((page) => svc.listRuns(u, page))
          ))
  )
  api.get("/runs/:id", (c) => withId(c, RunIdSchema, (u, id) => svc.getRun(u, id, deps.traceUiUrl)))
  api.post("/runs/:id/messages", async (c) => {
    const body = await json(c)
    return withId(c, RunIdSchema, (u, id) => svc.sendMessage(u, id, body))
  })
  api.post("/runs/:id/end", (c) => withId(c, RunIdSchema, svc.endConversation))
  api.post("/runs/:id/kill", (c) => withId(c, RunIdSchema, svc.killRun))
  // A test holds a whole run's content, so its body is the keeper's words only: the content comes from the record.
  api.post("/runs/:id/tests", async (c) => {
    const body = await json(c)
    return withId(c, RunIdSchema, (u, id) => svc.keepTest(u, id, body))
  })
  api.get("/agents/:id/tests", (c) => withUser(c, (u) => svc.listTests(u, c.req.param("id"))))
  api.post("/agents/:id/tests/run", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.runTests(u, c.req.param("id"), body ?? {}))
  })
  api.delete(
    "/agents/:id/tests/:test",
    (c) => withUser(c, (u) => svc.deleteTest(u, c.req.param("id"), c.req.param("test")))
  )
  api.get("/dashboard", (c) => {
    const { agent, job, period, trials, zone } = c.req.query()
    return withUser(c, (u) => svc.getDashboard(u, { agent, job, period, trials, zone }))
  })
  api.get("/dashboard/now", (c) => withUser(c, svc.getDashboardNow))
  api.get("/installation", (c) => {
    const { period, trials, zone } = c.req.query()
    return withUser(c, (u) => svc.getInstallation(u, { period, trials, zone }))
  })
  api.get("/installation/now", (c) => withUser(c, svc.getInstallationNow))
  api.get("/jobs", (c) => withUser(c, svc.listJobs))
  api.post("/jobs/:id/run", async (c) => {
    const body = await json(c)
    return withId(c, JobIdSchema, (u, id) => svc.runJob(u, id, body ?? {}))
  })
  api.post("/jobs/:id/pause", async (c) => {
    const body = await json(c)
    return withId(c, JobIdSchema, (u, id) => svc.setJobPaused(u, id, body))
  })
  api.post("/jobs/:id/admit", async (c) => {
    const body = await json(c)
    return withId(c, JobIdSchema, (u, id) => svc.admitJob(u, id, body))
  })
  api.delete("/jobs/:id/admit", (c) => withId(c, JobIdSchema, svc.revokeJob))
  api.post("/jobs/:id/test", (c) => withId(c, JobIdSchema, svc.testRelease))
  api.get(
    "/approvals",
    (c) =>
      withUser(c, (u) =>
        decodeStatusQuery(c.req.query("status")).pipe(
          Effect.mapError(() => new BadRequest({ reason: "invalid status" })),
          Effect.flatMap((status) => svc.listApprovals(u, status))
        ))
  )
  api.post("/approvals/:id/decision", async (c) => {
    const body = await json(c)
    return withId(c, ApprovalIdSchema, (u, id) => svc.decideApproval(u, id, body))
  })
  api.get("/agents", (c) => withUser(c, svc.listAgents))
  api.delete("/agents/:id", (c) => withUser(c, (u) => definitions.forgetAgent(u, c.req.param("id"))))
  api.get("/config", (c) => withUser(c, svc.getConfig))
  api.put("/config/bindings", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.putBinding(u, body))
  })
  api.delete("/config/bindings", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.deleteBinding(u, body))
  })
  api.get("/plugins", (c) => withUser(c, svc.listPlugins))
  api.post("/plugins/:id/grant", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.grantPlugin(u, c.req.param("id"), body))
  })
  api.delete("/plugins/:id/grant", (c) => withUser(c, (u) => svc.removePlugin(u, c.req.param("id"))))
  api.post("/plugins/:id/try", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.tryPlugin(u, c.req.param("id"), body))
  })
  api.get("/integrations", (c) => withUser(c, integrations.listIntegrations))
  api.post("/integrations/preview", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => integrations.previewIntegration(u, body))
  })
  api.post("/integrations", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => integrations.createIntegration(u, body))
  })
  api.put("/integrations/:id", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => integrations.updateIntegration(u, c.req.param("id"), body))
  })
  api.post("/integrations/:id/try", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => integrations.tryIntegration(u, c.req.param("id"), body))
  })
  api.delete("/integrations/:id", (c) => withUser(c, (u) => integrations.deleteIntegration(u, c.req.param("id"))))
  api.get("/definitions", (c) => withUser(c, definitions.listDefinitions))
  api.get(
    "/definitions/versions/:kind",
    (c) => withUser(c, (u) => definitions.listVersions(u, c.req.param("kind"), c.req.query("name") ?? ""))
  )
  api.get(
    "/definitions/versions/:kind/:hash",
    (c) => withUser(c, (u) => definitions.getVersion(u, c.req.param("kind"), c.req.param("hash")))
  )
  api.post("/definitions/agents", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => definitions.createAgent(u, body))
  })
  api.put("/definitions/agents/:id", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => definitions.updateAgent(u, c.req.param("id"), body))
  })
  api.delete("/definitions/agents/:id", (c) => withUser(c, (u) => definitions.deleteAgent(u, c.req.param("id"))))
  api.post("/agents/:id/try", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => definitions.tryAgent(u, c.req.param("id"), body))
  })
  api.get("/packs", (c) => withUser(c, packs.listPacks))
  api.post("/packs/:id/plan", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => packs.planPack(u, c.req.param("id"), body))
  })
  api.post("/packs/:id/install", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => packs.installPack(u, c.req.param("id"), body))
  })
  api.post("/packs/:id/remove/plan", (c) => withUser(c, (u) => packs.planPackRemoval(u, c.req.param("id"))))
  api.post("/packs/:id/remove", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => packs.removePack(u, c.req.param("id"), body))
  })
  api.post("/packs/:id/detach", (c) => withUser(c, (u) => packs.detachPack(u, c.req.param("id"))))
  // The body is the zip itself.
  api.post("/packs", async (c) => {
    const file = new Uint8Array(await c.req.arrayBuffer())
    return withUser(c, (u) => packs.uploadPack(u, file))
  })
  api.delete("/packs/:id/file", (c) => withUser(c, (u) => packs.deletePackFile(u, c.req.param("id"))))
  api.post("/definitions/skills", async (c) => {
    const body = await c.req.json().catch(() => null)
    return withUser(c, (u) => definitions.createSkill(u, body))
  })
  api.put("/definitions/skills/:id", async (c) => {
    const body = await c.req.json().catch(() => null)
    return withUser(c, (u) => definitions.updateSkill(u, c.req.param("id"), body))
  })
  api.delete("/definitions/skills/:id", (c) => withUser(c, (u) => definitions.deleteSkill(u, c.req.param("id"))))
  api.get("/peers", (c) => withUser(c, remoteAgents.listPeers))
  // A worker of the tenant reads it: nothing is saved, and no task is sent.
  api.post("/peers/card", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => remoteAgents.readCard(u, body))
  })
  api.post("/peers", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => remoteAgents.createPeer(u, body))
  })
  api.put("/peers/:id", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => remoteAgents.updatePeer(u, c.req.param("id"), body))
  })
  api.delete("/peers/:id", (c) => withUser(c, (u) => remoteAgents.deletePeer(u, c.req.param("id"))))
  api.post("/definitions/jobs", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => definitions.createJob(u, body))
  })
  api.put("/definitions/jobs/:id", async (c) => {
    const body = await json(c)
    return withId(c, JobIdSchema, (u, id) => definitions.updateJob(u, id, body))
  })
  api.delete("/definitions/jobs/:id", (c) => withId(c, JobIdSchema, definitions.deleteJob))
  api.get("/settings", (c) => withUser(c, svc.getSettings))
  api.put("/settings", async (c) => {
    const body = await json(c)
    return withUser(c, (u) => svc.putSettings(u, body))
  })

  app.route("/api", api)
  const tellOfApprovals = deps.channels === undefined
    ? Effect.void
    : svc.approvalNotices(deps.channels, deps.consoleUrl)
  // `ready` builds the layers now (bad policy or config fails at startup, not on the first request); `dispose` releases them.
  return Object.assign(app, {
    store: deps.store,
    health,
    /** Stops being ready and ends the live streams: what a stopping instance does before it closes its servers. */
    drain: () => {
      health.drain()
      for (const end of [...streams]) end()
    },
    ready: () => runtime.runPromise(svc.reconcileAllSchedules),
    /**
     * Tries again for the tenants whose schedules could not be made to match their jobs, and looks a second time at what
     * was made to match.
     */
    retrySchedules: () => runtime.runPromise(svc.retrySchedules),
    /** Finishes what an outage left undone: decisions that did not reach their run. */
    sweep: () => runtime.runPromise(svc.deliverDecisions),
    /**
     * Hands the events kept with writes to their handlers: the log, unless `Deps.eventHandlers` says otherwise, and
     * always the one that tells a run its turn has come.
     */
    deliverEvents: () =>
      runtime.runPromise(
        svc.deliverEvents([...(rawDeps.eventHandlers ?? [svc.logHandler]), svc.turnHandler(deps.controller)])
      ).then(() => undefined),
    /** Tells each tenant's chat channel of the approvals that wait and that it was not told of. */
    tellOfApprovals: () => runtime.runPromise(tellOfApprovals),
    /** Gives the places that came free with nobody to say so to the runs that wait for their turn. */
    giveTurns: () => runtime.runPromise(svc.sweepTurns),
    /** Measures what the groups of worker machines follow, and what waits for a person to look at it. */
    measure: () => runtime.runPromise(Effect.andThen(svc.measurePools, svc.measureEvents)),
    /** Removes the events delivered a week ago. */
    pruneEvents: () => runtime.runPromise(svc.pruneDeliveredEvents).then(() => undefined),
    /** Adds up what runs that have ended used, for the dashboards. Returns how many. */
    countEndedRuns: () => runtime.runPromise(svc.countEndedRuns()),
    /** Closes the runs whose workflow ended without saying how. */
    reconcileRuns: () => runtime.runPromise(svc.reconcileRuns),
    /** Runs a program on the app's runtime, so its spans and logs are exported like the API's own. */
    run: <A>(program: Effect.Effect<A>) => runtime.runPromise(program),
    /** The same, for a program that needs the API's services: what serves calls from other agents. */
    runApi: <A>(program: Effect.Effect<A, unknown, svc.ApiServices>) => runtime.runPromise(program),
    dispose: () => runtime.dispose()
  })
}
