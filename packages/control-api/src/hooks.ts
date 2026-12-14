import type { SecretStore } from "@agent-platform/arc-config"
import { Effect, Redacted, Schema } from "effect"
import { Hono } from "hono"
import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import type { RunController } from "./controller"
import { type Job, jobHash, type JobPush } from "./jobs"
import { noScopes, type Scopes } from "./scopes"
import { admissionStatus, jobBindingsHash, releaseOf, runRelease } from "./service"
import type { Store } from "./store"
import { TokenBuckets } from "./throttle"

// Hook ingress (push mode): an external system starts a run by POSTing a CloudEvent to /hooks/{jobId}.
// It is a separate app from the console API: different callers, no console auth, scaled on its own. It is stateless
// apart from the throttle buckets: it authenticates, validates, starts a durable workflow and answers 202. No agent
// work happens inside the request.
//
// Order matters: size cap, authentication, throttle, validation, concurrency cap, start. Authentication comes before the
// throttle so an unauthenticated caller cannot use up a real producer's budget.
// Hook runs get NO approval waivers (decided by Luca): every write in them waits for a human.

const MAX_SKEW_SECONDS = 300
const DEFAULT_MAX_BODY = 64 * 1024
const DEFAULT_MAX_STRING = 500

export interface HookDeps {
  jobs: readonly Job[]
  store: Store
  controller: RunController
  secrets: SecretStore
  scopes?: Scopes
  /** Seconds since the epoch; injectable for tests. */
  nowSeconds?: () => number
  buckets?: TokenBuckets
  /** How to run a request's program. The server passes the API app's runner so hooks are traced too. */
  run?: <A>(program: Effect.Effect<A>) => Promise<A>
}

const CloudEvent = Schema.Struct({
  specversion: Schema.Literal("1.0"),
  id: Schema.NonEmptyString.check(Schema.isMaxLength(200)),
  source: Schema.NonEmptyString,
  type: Schema.NonEmptyString,
  data: Schema.Record(Schema.String, Schema.Unknown)
})

export type HookResult = { status: 202 | 400 | 401 | 404 | 413 | 422 | 429 | 503; body: unknown; retryAfter?: number }
const reject = (status: HookResult["status"], error: string, retryAfter?: number): HookResult => ({
  status,
  body: { error },
  retryAfter
})

const sign = (secret: string, timestamp: string, body: string) =>
  createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")

/** Constant-time check of `sha256=<hex>` against any active secret (current and next, for rotation). */
export const verifySignature = (
  secrets: readonly Redacted.Redacted<string>[],
  timestamp: string,
  body: string,
  header: string | undefined
): boolean => {
  const given = header?.startsWith("sha256=") ? header.slice(7) : ""
  let ok = false
  for (const s of secrets) { // no early exit: the time taken does not say which secret matched
    const expected = sign(Redacted.value(s), timestamp, body)
    ok = (given.length === expected.length && timingSafeEqual(Buffer.from(given), Buffer.from(expected))) || ok
  }
  return ok
}

/** Takes the declared fields from the event data, with their declared types; anything else is dropped. */
const mapInput = (
  push: JobPush,
  data: Record<string, unknown>
): Record<string, string | number | boolean> | undefined => {
  const out: Record<string, string | number | boolean> = {}
  const maxString = push.maxStringLength ?? DEFAULT_MAX_STRING
  for (const [name, type] of Object.entries(push.input)) {
    const v = data[name]
    if (typeof v !== type) return undefined
    if (typeof v === "string" && v.length > maxString) return undefined
    if (typeof v === "number" && !Number.isFinite(v)) return undefined
    out[name] = v as string | number | boolean
  }
  return out
}

/** Event id to run id: stable, and safe as a workflow id whatever the caller sent. */
export const hookRunId = (jobId: string, eventId: string) =>
  `hook-${jobId}-${createHash("sha256").update(eventId).digest("hex").slice(0, 32)}`

const handle = (
  d: HookDeps,
  buckets: TokenBuckets,
  jobId: string,
  headers: (n: string) => string | undefined,
  body: string | "too_large"
) =>
  Effect.gen(function*() {
    const job = d.jobs.find((j) => j.id === jobId && j.push)
    const push = job?.push
    if (!job || !push) return reject(404, "not found")
    // A hook is live only while the manager's admission matches the deployed definition.
    const admissions = yield* d.store.listAdmissions(job.tenant)
    const agents = yield* d.store.listAgents(job.tenant)
    const agent = agents.find((a) => a.id === job.agentId)
    const integrations = yield* d.store.listIntegrations(job.tenant)
    const status = admissionStatus(
      job,
      admissions.find((a) => a.jobId === job.id),
      agent,
      integrations,
      jobBindingsHash(d.scopes ?? noScopes, yield* d.store.listBindings(job.tenant), job)
    )
    if (status !== "admitted") return reject(404, "not found")

    if (body === "too_large") return reject(413, "payload too large")

    const timestamp = headers("x-timestamp") ?? ""
    const now = (d.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))()
    const secrets = yield* d.secrets.get(push.secret)
    if (secrets.length === 0) {
      yield* Effect.logError("hook secret is not configured").pipe(Effect.annotateLogs({ jobId }))
      return reject(503, "hook is not configured") // misconfiguration is a fault, not a pass
    }
    const fresh = /^\d+$/.test(timestamp) && Math.abs(now - Number(timestamp)) <= MAX_SKEW_SECONDS
    if (!fresh || !verifySignature(secrets, timestamp, body, headers("x-signature-256"))) {
      yield* Effect.logWarning("hook rejected: bad signature or stale timestamp").pipe(Effect.annotateLogs({ jobId }))
      return reject(401, "unauthorized")
    }

    const wait = buckets.take(`hook:${job.id}`, push.ratePerMinute)
    if (wait > 0) return reject(429, "rate limit", wait)

    const parsed = yield* Effect.try({ try: () => JSON.parse(body) as unknown, catch: () => undefined }).pipe(
      Effect.orElseSucceed(() => undefined)
    )
    const event = parsed === undefined
      ? undefined
      : yield* Schema.decodeUnknownEffect(CloudEvent)(parsed).pipe(
        Effect.option,
        Effect.map((o) => (o._tag === "Some" ? o.value : undefined))
      )
    if (!event) return reject(400, "not a CloudEvent (structured JSON mode, specversion 1.0)")
    if (event.type !== push.eventType) return reject(422, "event type not accepted by this hook")
    const input = mapInput(push, event.data)
    if (!input) return reject(422, "event data does not match the hook's declared input")

    // Parallelisation cap: runs of this hook that are still going (including waiting for a human).
    const requester = `hook:${job.id}`
    const running = (yield* d.store.listRuns(job.tenant)).filter((r) =>
      r.requester === requester &&
      (r.status === "running" || r.status === "waiting_approval" || r.status === "waiting_input")
    ).length
    if (running >= push.maxConcurrent) return reject(429, "too many runs of this hook are in progress", 30)

    const runId = hookRunId(job.id, event.id)
    const { started } = yield* d.controller.start(runId, {
      agentId: job.agentId,
      tenant: job.tenant,
      requester,
      input: { ...job.input, ...input },
      jobId: job.id,
      jobVersion: jobHash(job),
      release: runRelease(releaseOf(job, agent, integrations))
    })
    if (started) {
      yield* d.store.appendAudit({
        runId,
        ts: new Date((d.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))() * 1000).toISOString(),
        step: "job.started",
        outcome: `${job.id} by hook (event ${event.id})`
      })
    }
    return { status: 202, body: { runId, duplicate: !started } } satisfies HookResult
  }).pipe(
    Effect.catch((e) =>
      Effect.logError("hook failed: backing system", e).pipe(Effect.as(reject(503, "temporarily unavailable")))
    )
  )

/** Reads at most `max` bytes; larger bodies are refused without buffering them. */
const readCapped = async (req: Request, max: number): Promise<string | "too_large"> => {
  const declared = Number(req.headers.get("content-length") ?? 0)
  if (declared > max) return "too_large"
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      void reader.cancel()
      return "too_large"
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

export function createHookApp(deps: HookDeps) {
  const buckets = deps.buckets ?? new TokenBuckets()
  const app = new Hono()
  app.get("/healthz", (c) => c.json({ ok: true }))
  app.post("/hooks/:jobId", async (c) => {
    const jobId = c.req.param("jobId")
    const max = deps.jobs.find((j) => j.id === jobId)?.push?.maxBodyBytes ?? DEFAULT_MAX_BODY
    const body = await readCapped(c.req.raw, max)
    // The edge: the only place this app runs an Effect.
    const run: NonNullable<HookDeps["run"]> = deps.run ?? ((program) => Effect.runPromise(program))
    const out = await run(
      handle(deps, buckets, jobId, (n) => c.req.header(n), body).pipe(
        Effect.catchDefect(() => Effect.succeed(reject(503, "temporarily unavailable")))
      )
    )
    if (out.retryAfter) c.header("retry-after", String(out.retryAfter))
    return c.json(out.body as never, out.status)
  })
  return app
}
