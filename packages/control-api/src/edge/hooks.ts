import type { SecretStore } from "@agent-platform/arc-config"
import { Clock, Effect, Redacted, Schema } from "effect"
import { Hono } from "hono"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { type DataSourceCatalog, noDataSources } from "../catalog/data-sources"
import { noPeers, type PeerCatalog } from "../catalog/peers"
import { noPlugins, type PluginCatalog } from "../catalog/plugins"
import { noSkills, type SkillCatalog } from "../catalog/skills"
import { inputFrom, readCapped } from "../domain/input"
import { isJobId, type Job, jobHash, type JobPush } from "../domain/jobs"
import { isAtWork } from "../domain/moves"
import { hookRunId } from "../domain/run-ids"
import { noScopes, type Scopes } from "../domain/scopes"
import {
  admissionStatus,
  isQueueFull,
  jobBindingsHash,
  limitsOf,
  QUEUE_FULL,
  readGrants,
  releaseOf,
  runRelease,
  sourcesOf,
  startedRun
} from "../service"
import type { Store } from "../store/store"
import { type A2aDeps, createA2aRoutes } from "./a2a"
import type { RunController } from "./controller"
import type { Health } from "./health"
import { passOn } from "./pass-on"
import { TokenBuckets } from "./throttle"

// Hook ingress (push mode): an external system starts a run by POSTing an event to /hooks/{jobId}: a CloudEvent signed
// our way, or an event as Stripe sends it (`format` in the job's `push`). Jobs in git and jobs made in the console both.
// It is a separate app from the console API: different callers, no console auth, scaled on its own. It is stateless
// apart from the throttle buckets and the turns its events of one job take: it authenticates, validates, starts a durable workflow and answers 202. No agent
// work happens inside the request.
//
// Order matters: size cap, authentication, throttle, validation, concurrency cap, start. Authentication comes before the
// throttle so an unauthenticated caller cannot use up a real producer's budget.
// Hook runs get NO approval waivers (decided by Luca): every write in them waits for a human.

const MAX_SKEW_SECONDS = 300
const DEFAULT_MAX_BODY = 64 * 1024

export interface HookDeps {
  /** The API's probes, served here too (/livez, /readyz), so the hook port can be probed on its own. */
  health?: Health
  /** The jobs in git. Jobs made in the console are read from the store at each request. */
  jobs: readonly Job[]
  store: Store
  controller: RunController
  secrets: SecretStore
  scopes?: Scopes
  /** Where agents' tools come from besides saved integrations: a release holds their versions too. */
  dataSources?: DataSourceCatalog
  plugins?: PluginCatalog
  skills?: SkillCatalog
  peers?: PeerCatalog
  buckets?: TokenBuckets
  /** How to run a request's program. The server passes the API app's runner so hooks are traced too. */
  run?: <A>(program: Effect.Effect<A>) => Promise<A>
  /** Calls from other agents (A2A), served here too. Needs the API's services, for its policy. */
  a2a?: Pick<A2aDeps, "api" | "publicUrl" | "waitMs" | "maxWaiting" | "waitingPerClient">
}

/** When a sender should try again whose event came while the tenant was being moved to another installation. */
const MOVING_SECONDS = 60
/** How long an event may take that is passed on: a little longer than it may take where it goes. */
const PASS_ON_SECONDS = 15

const CloudEvent = Schema.Struct({
  specversion: Schema.Literal("1.0"),
  id: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  source: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  data: Schema.Record(Schema.String, Schema.Unknown)
})

export type HookResult = {
  status: 202 | 400 | 401 | 404 | 409 | 413 | 422 | 429 | 503
  body: unknown
  retryAfter?: number
}
const reject = (status: HookResult["status"], error: string, retryAfter?: number): HookResult => ({
  status,
  body: { error },
  retryAfter
})

const sign = (secret: string, timestamp: string, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")

/** Does any of the given signatures match any active secret? No early exit: the time taken says nothing. */
const anyMatch = (
  secrets: readonly Redacted.Redacted<string>[],
  timestamp: string,
  body: string,
  given: readonly string[]
): boolean => {
  let ok = false
  for (const s of secrets) {
    const expected = sign(Redacted.value(s), timestamp, body)
    for (const g of given) {
      ok = (g.length === expected.length && timingSafeEqual(Buffer.from(g), Buffer.from(expected))) || ok
    }
  }
  return ok
}

/** Constant-time check of `sha256=<hex>` against any active secret (current and next, for rotation). */
export const verifySignature = (
  secrets: readonly Redacted.Redacted<string>[],
  timestamp: string,
  body: string,
  header: string | undefined
): boolean => anyMatch(secrets, timestamp, body, [header?.startsWith("sha256=") ? header.slice(7) : ""])

/**
 * Stripe's scheme (docs.stripe.com/webhooks): `Stripe-Signature: t=<seconds>,v1=<hex>[,v1=<hex>]`, an HMAC-SHA256 of
 * `<t>.<body>` with the endpoint's signing secret (whsec_...). Only v1 counts; the time must be fresh, as ours.
 */
export const verifyStripeSignature = (
  secrets: readonly Redacted.Redacted<string>[],
  body: string,
  header: string | undefined,
  nowSeconds: number
): boolean => {
  const parts = (header ?? "").split(",").map((p) => p.trim().split("="))
  const t = parts.find(([k]) => k === "t")?.[1] ?? ""
  const v1 = parts.flatMap(([k, v]) => k === "v1" && v ? [v] : [])
  const fresh = /^\d+$/.test(t) && Math.abs(nowSeconds - Number(t)) <= MAX_SKEW_SECONDS
  return fresh && v1.length > 0 && anyMatch(secrets, t, body, v1)
}

/** Our scheme: a fresh `x-timestamp` and `x-signature-256: sha256=<hex>` of `<timestamp>.<body>`. */
const verifyTimed = (
  secrets: readonly Redacted.Redacted<string>[],
  body: string,
  timestamp: string,
  header: string | undefined,
  nowSeconds: number
) =>
  /^\d+$/.test(timestamp) && Math.abs(nowSeconds - Number(timestamp)) <= MAX_SKEW_SECONDS &&
  verifySignature(secrets, timestamp, body, header)

// What Stripe sends: its event id, its type, and the object it is about.
const StripeEvent = Schema.Struct({
  id: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  type: Schema.NonEmptyString,
  data: Schema.Struct({ object: Schema.Record(Schema.String, Schema.Unknown) })
})

/** The parts of an event a run needs, whichever format it came in. */
const eventOf = (stripe: boolean, parsed: unknown) =>
  (stripe
    ? Effect.map(Schema.decodeUnknownEffect(StripeEvent)(parsed), (e) => ({
      id: e.id,
      type: e.type,
      data: e.data.object
    }))
    : Effect.map(Schema.decodeUnknownEffect(CloudEvent)(parsed), (e) => ({ id: e.id, type: e.type, data: e.data })))
    .pipe(Effect.orElseSucceed(() => undefined))

/** A hook's job: from git, or made in the console (then its secret must still be one its tenant may use). */
interface Found {
  readonly job: Job
  readonly push: JobPush
  readonly fromConsole: boolean
}

/** The job a hook names, if it has a push. Git wins an id, as everywhere. */
export const findHookJob = (d: Pick<HookDeps, "jobs" | "store">, jobId: string) =>
  Effect.gen(function*() {
    const git = d.jobs.find((j) => j.id === jobId)
    if (git) return git.push ? { job: git, push: git.push, fromConsole: false } : undefined
    const made = isJobId(jobId) ? (yield* d.store.getJobDefinition(jobId))?.job : undefined
    return made?.push ? { job: made, push: made.push, fromConsole: true } : undefined
  })

const handle = (
  d: HookDeps,
  buckets: TokenBuckets,
  found: Found | undefined,
  headers: (n: string) => string | undefined,
  body: string | "too_large"
) =>
  Effect.gen(function*() {
    if (!found) return reject(404, "not found")
    const { job, push } = found
    const jobId = job.id
    // A hook is live only while the manager's admission matches the deployed definition.
    const admissions = yield* d.store.listAdmissions(job.tenant)
    const agents = yield* d.store.listAgents(job.tenant)
    const agent = agents.find((a) => a.id === job.agentId)
    const sources = sourcesOf(job.tenant, {
      integrations: yield* d.store.listIntegrations(job.tenant),
      scopes: d.scopes ?? noScopes,
      dataSources: d.dataSources ?? noDataSources,
      skills: d.skills ?? noSkills,
      peers: d.peers ?? noPeers,
      madeSkills: yield* d.store.listSkillDefinitions(job.tenant),
      madePeers: yield* d.store.listPeerDefinitions(job.tenant),
      plugins: d.plugins ?? noPlugins,
      grants: yield* readGrants(d.store)
    })
    const status = admissionStatus(
      job,
      admissions.find((a) => a.jobId === job.id),
      agent,
      sources,
      agents,
      jobBindingsHash(d.scopes ?? noScopes, yield* d.store.listBindings(job.tenant), job, agent, sources, agents)
    )
    if (status !== "admitted") return reject(404, "not found")

    if (body === "too_large") return reject(413, "payload too large")

    const nowMs = yield* Clock.currentTimeMillis // Effect's clock, so tests can move it
    const now = Math.floor(nowMs / 1000)
    // A console job's secret is one the tenant may use (scopes.json, hookSecrets), checked again here: the list may
    // have changed since the job was saved, and a name no longer permitted is not used.
    const permitted = !found.fromConsole ||
      (d.scopes ?? noScopes).tenants[job.tenant]?.hookSecrets?.includes(push.secret) === true
    const secrets = permitted ? yield* d.secrets.get(push.secret) : []
    if (secrets.length === 0) {
      yield* Effect.logError(permitted ? "hook secret is not configured" : "hook secret is not permitted").pipe(
        Effect.annotateLogs({ jobId })
      )
      return reject(503, "hook is not configured") // misconfiguration is a fault, not a pass
    }
    const stripe = push.format === "stripe"
    const signed = stripe
      ? verifyStripeSignature(secrets, body, headers("stripe-signature"), now)
      : verifyTimed(secrets, body, headers("x-timestamp") ?? "", headers("x-signature-256"), now)
    if (!signed) {
      yield* Effect.logWarning("hook rejected: bad signature or stale timestamp").pipe(Effect.annotateLogs({ jobId }))
      return reject(401, "unauthorized")
    }

    const wait = buckets.take(`hook:${job.tenant}/${job.id}`, push.ratePerMinute, nowMs)
    if (wait > 0) return reject(429, "rate limit", wait)

    const parsed = yield* Effect.try({ try: () => JSON.parse(body) as unknown, catch: () => undefined }).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    const event = parsed === undefined ? undefined : yield* eventOf(stripe, parsed)
    if (!event) {
      return reject(400, stripe ? "not a Stripe event" : "not a CloudEvent (structured JSON mode, specversion 1.0)")
    }
    if (event.type !== push.eventType) return reject(422, "event type not accepted by this hook")
    const input = inputFrom(push, event.data)
    if (!input) return reject(422, "event data does not match the hook's declared input")

    const requester = `hook:${job.id}`
    const runId = hookRunId(job.id, event.id)
    const startedAt = new Date(nowMs).toISOString()
    // One at a time for a job, across API instances, so events arriving together are counted against its limit.
    /** That the event started a run is written once, also when it was a redelivery that got that far. */
    const noted = Effect.gen(function*() {
      if ((yield* d.store.listAudit(runId)).some((e) => e.step === "job.started")) return
      yield* d.store.appendAudit({
        runId,
        ts: startedAt,
        step: "job.started",
        outcome: `${job.id} by hook (event ${event.id})`
      })
    })
    // A time limit inside the turn: a call that stalls must not hold up every later event of the job.
    return yield* d.store.withLock(
      `hook:${job.tenant}/${job.id}`,
      Effect.timeout(
        Effect.gen(function*() {
          // A redelivery starts nothing, so the cap does not turn it away.
          const known = yield* d.store.getRun(runId)
          if (known) {
            // Another tenant once had a job of this name and an event of this id: nothing here ran it.
            if (known.tenant !== job.tenant) return reject(409, "this event id has been used")
            yield* noted
            return { status: 202, body: { runId, duplicate: true } } satisfies HookResult
          }
          // Parallelisation cap: runs of this hook that are still going (including waiting for a human). A member of a
          // team is part of its lead's run.
          const running = yield* d.store.countUnendedRuns(job.tenant, requester)
          if (running >= push.maxConcurrent) return reject(429, "too many runs of this hook are in progress", 30)
          const limits = limitsOf(d.scopes ?? noScopes, job.tenant, job)
          if (yield* isQueueFull(d.store, job.tenant, limits)) return reject(429, QUEUE_FULL, 30)

          const { started } = yield* d.controller.start(runId, {
            agentId: job.agentId,
            tenant: job.tenant,
            requester,
            input: { ...job.input, ...input },
            jobId: job.id,
            jobVersion: jobHash(job),
            release: runRelease(releaseOf(job, agent, sources, agents))
          })
          // The id was used, and by a run nobody recorded: it may be of another tenant's job that once had this name.
          if (!started && !(yield* d.controller.isRunOf(runId, job.tenant))) {
            return reject(409, "this event id has been used")
          }
          // Kept at once, so it counts before a worker has reported it. A report that came first stays.
          yield* d.store.insertRunIfAbsent(
            startedRun({ id: runId, tenant: job.tenant, agentId: job.agentId, startedAt, requester }, limits)
          )
          yield* noted
          return { status: 202, body: { runId, duplicate: !started } } satisfies HookResult
        }),
        "10 seconds"
      )
    )
  }).pipe(
    Effect.catch((e) =>
      Effect.logError("hook failed: backing system", e).pipe(Effect.as(reject(503, "temporarily unavailable")))
    )
  )

export function createHookApp(deps: HookDeps) {
  const buckets = deps.buckets ?? new TokenBuckets()
  const app = new Hono()
  app.get("/healthz", (c) => c.json({ ok: true }))
  // The same probes as the API's, and the same answer: this instance is one process.
  if (deps.health) deps.health.mount(app)
  if (deps.a2a) {
    app.route("/", createA2aRoutes({ ...deps.a2a, secrets: deps.secrets, stopping: deps.health?.stopping }))
  }
  app.post("/hooks/:jobId", async (c) => {
    // The edge: the only place this app runs an Effect.
    const run: NonNullable<HookDeps["run"]> = deps.run ?? ((program) => Effect.runPromise(program))
    const safely = <A, B>(program: Effect.Effect<A, unknown>, failed: B): Promise<A | B> =>
      run(program.pipe(
        Effect.catch((e) => Effect.logError("hook failed: backing system", e).pipe(Effect.as<A | B>(failed))),
        Effect.catchDefect(() => Effect.succeed<A | B>(failed))
      ))
    // Which job, before the body: its own size limit applies. A store that cannot say is a 503, not a 404.
    const found = await safely(
      Effect.gen(function*() {
        const f = yield* findHookJob(deps, c.req.param("jobId"))
        return { f, move: f && (yield* deps.store.getMove(f.job.tenant)) }
      }),
      "unavailable" as const
    )
    if (found === "unavailable") return c.json({ error: "temporarily unavailable" }, 503)
    const { move } = found
    if (!isAtWork(move) && !move?.to) {
      c.header("retry-after", String(MOVING_SECONDS))
      return c.json({ error: "temporarily unavailable" }, 503)
    }
    const body = await readCapped(c.req.raw, found.f?.push.maxBodyBytes ?? DEFAULT_MAX_BODY)
    if (move?.state === "moved" && move.to) {
      return body === "too_large"
        ? c.json({ error: "payload too large" }, 413)
        : passOn(c, { to: move.to, seconds: PASS_ON_SECONDS, body })
    }
    const out = await safely(
      handle(deps, buckets, found.f, (n) => c.req.header(n), body),
      reject(503, "temporarily unavailable")
    )
    if (out.retryAfter) c.header("retry-after", String(out.retryAfter))
    return c.json(out.body as never, out.status)
  })
  return app
}
