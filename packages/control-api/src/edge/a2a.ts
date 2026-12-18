import { type A2aOps, A2aRefusal, type A2aTask, agentCard, ENDED, serveRpc } from "@agent-platform/arc-a2a"
import type { SecretStore } from "@agent-platform/arc-config"
import { Clock, Data, Effect, Redacted, Schema } from "effect"
import { type Context, Hono } from "hono"
import { createHash, timingSafeEqual } from "node:crypto"
import { isClientAllowed } from "../domain/authz"
import { BadRequest, Conflict, NotFound, Unavailable } from "../domain/errors"
import { runId as makeRunId } from "../domain/ids"
import { inputFrom, readCapped } from "../domain/input"
import { type Job, type JobA2a, jobHash } from "../domain/jobs"
import type { Run } from "../domain/types"
import type { ApiServices } from "../service"
import {
  admissionStatus,
  ControllerTag,
  jobBindingsHash,
  JobsTag,
  releaseOf,
  runRelease,
  ScopesTag,
  store,
  tenantSources
} from "../service"
import { answerOf } from "../service/release-test"
import type { AuditStore, ConfigStore, DefinitionStore, RunStore } from "../store/store"
import { TokenBuckets } from "./throttle"

// Inbound A2A: another agent, on this platform or another, calls an admitted job as a skill. Served beside the hooks,
// on their port: a caller is a service, not a console user. A job says which clients may call it (`a2a.clients`), a
// manager admits that with the rest of the release, and each client proves who it is with a bearer token whose secret
// name is in scopes.json (`a2aClients`). Every call is checked by Cedar. A task is a run: the caller reads only its
// own, and the writes in it wait for approval here, on the platform that makes them.

/** Runs a program with the API's services: its store, policy, jobs and scopes. */
export type RunApi = <A>(program: Effect.Effect<A, unknown, ApiServices>) => Promise<A>

export interface A2aDeps {
  api: RunApi
  secrets: SecretStore
  /** Where callers reach this server, for the card's address. Unset: taken from the request. */
  publicUrl?: string | undefined
  buckets?: TokenBuckets
}

const MAX_BODY = 64 * 1024
/** A chain longer than this is refused: what stops two agents calling each other for ever. */
export const MAX_HOPS = 3

const Metadata = Schema.Struct({
  /** How many calls led here, this one included. A caller that does not say is one. */
  hops: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  /** What the caller can spare: the run takes the smaller of this and its own limit. */
  maxTokens: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)))
})

/** The job a call names, if it takes calls. Git wins an id, as everywhere. */
const findJob = (jobId: string) =>
  Effect.gen(function*() {
    const git = (yield* JobsTag).find((j) => j.id === jobId)
    if (git) return git.a2a ? { job: git, a2a: git.a2a, fromConsole: false } : undefined
    const made = (yield* store((s: DefinitionStore) => s.listAllJobDefinitions())).find((m) => m.id === jobId)?.job
    return made?.a2a ? { job: made, a2a: made.a2a, fromConsole: true } : undefined
  })

const sha = (value: string) => createHash("sha256").update(value).digest()

/**
 * Which of the tenant's clients the bearer token is. Compared by hash, every secret, so the time taken says nothing
 * of which matched or how far. A token two clients share names neither.
 */
const clientOf = (tenant: Job["tenant"], header: string | undefined, secrets: SecretStore) =>
  Effect.gen(function*() {
    const token = header?.startsWith("Bearer ") ? header.slice(7) : ""
    const given = sha(token)
    const clients = Object.entries((yield* ScopesTag).tenants[tenant]?.a2aClients ?? {})
    const matched: string[] = []
    for (const [client, secret] of clients) {
      let ok = false
      for (const value of yield* secrets.get(secret)) ok = timingSafeEqual(given, sha(Redacted.value(value))) || ok
      if (ok) matched.push(client)
    }
    return token !== "" && matched.length === 1 ? matched[0] : undefined
  })

interface Caller {
  readonly client: string
  readonly job: Job
  readonly a2a: JobA2a
}

/** The release in force, and whether the manager's admission is of it. */
const admitted = (job: Job) =>
  Effect.gen(function*() {
    const admissions = yield* store((s: DefinitionStore) => s.listAdmissions(job.tenant))
    const agents = yield* store((s: DefinitionStore) => s.listAgents(job.tenant))
    const agent = agents.find((a) => a.id === job.agentId)
    const sources = yield* tenantSources(job.tenant)
    const bound = jobBindingsHash(
      yield* ScopesTag,
      yield* store((s: ConfigStore) => s.listBindings(job.tenant)),
      job,
      agent,
      sources,
      agents
    )
    const status = admissionStatus(job, admissions.find((a) => a.jobId === job.id), agent, sources, agents, bound)
    return {
      // A conversation waits for a person, which a calling agent is not.
      admitted: status === "admitted" && agent?.conversation !== true,
      agent,
      release: releaseOf(job, agent, sources, agents)
    }
  })

const resource = (job: Job, a2a: JobA2a, isAdmitted: boolean) => ({
  id: job.id,
  tenant: job.tenant,
  admitted: isAdmitted,
  clients: a2a.clients
})

/**
 * The run a message names: the same message from the same client is the same run. The tenant is part of it, as a
 * deleted console job's id may be taken by another.
 */
const runIdOf = ({ client, job }: Caller, messageId: string) => {
  const digest = createHash("sha256").update(`${job.tenant}\0${client}\0${messageId}`).digest("hex")
  return makeRunId(`a2a-${job.id}-${digest.slice(0, 32)}`)
}

const isRunOf = (jobId: string, id: string) =>
  id.startsWith(`a2a-${jobId}-`) && /^[0-9a-f]{32}$/.test(id.slice(`a2a-${jobId}-`.length))

const stateOf = (run: Run): A2aTask["state"] =>
  run.status === "cancelled" || run.outcome === "cancelled"
    ? "canceled"
    : run.outcome === "rejected" || run.outcome === "denied"
    ? "rejected"
    : run.status === "succeeded"
    ? "completed"
    : run.status === "failed"
    ? "failed"
    : "working"

/**
 * The run as it stands. Its workflow can end without a report (it could not start, or was ended in Temporal), which
 * would leave the task at work for ever and hold one of the job's places. Such a run is a person's to look at.
 */
const current = (run: Run) =>
  Effect.gen(function*() {
    if (ENDED.has(stateOf(run)) || (yield* (yield* ControllerTag).isOpen(run.id))) return run
    // It may have reported its end while we asked.
    const read = yield* store((s: RunStore) => s.getRun(run.id))
    if (!read || ENDED.has(stateOf(read))) return read ?? run
    const lost: Run = { ...read, status: "failed", outcome: "escalated" }
    yield* store((s: RunStore) => s.upsertRun(lost))
    const ts = new Date(yield* Clock.currentTimeMillis).toISOString()
    yield* store((s: AuditStore) =>
      s.appendAudit({ runId: run.id, ts, step: "finish", outcome: "escalated: ended without a report" })
    )
    return lost
  })

const taskOf = (stored: Run) =>
  Effect.gen(function*() {
    const run = yield* current(stored)
    const state = stateOf(run)
    const output = state === "completed" ? answerOf(yield* store((s: RunStore) => s.listRunEvents(run.id))) : undefined
    return {
      id: run.id,
      contextId: run.id,
      state,
      status: run.outcome ?? run.status,
      ...(output ? { output } : {}),
      at: run.startedAt
    } satisfies A2aTask
  })

/** The caller's own task of this job. Another's looks like one that does not exist. */
const ownRun = ({ client, job }: Caller, id: string) =>
  Effect.gen(function*() {
    const run = isRunOf(job.id, id) ? yield* store((s: RunStore) => s.getRun(makeRunId(id))) : undefined
    return run && run.tenant === job.tenant && run.requester === `a2a:${client}`
      ? run
      : yield* Effect.fail(new NotFound())
  })

const send = (
  caller: Caller,
  request: Parameters<A2aOps["send"]>[0],
  buckets: TokenBuckets
) =>
  Effect.gen(function*() {
    const { a2a, client, job } = caller
    const bad = (reason: string) => Effect.fail(new BadRequest({ reason }))
    const busy = (reason: string) => Effect.fail(new Busy({ reason }))
    const meta = yield* Schema.decodeUnknownEffect(Metadata)(request.metadata).pipe(
      Effect.mapError(() => new BadRequest({ reason: "hops and maxTokens are whole numbers above 0" }))
    )
    const hops = meta.hops ?? 1
    if (request.messageId.length > 200) return yield* bad("the messageId is longer than 200 characters")
    const runId = runIdOf(caller, request.messageId)
    // A repeat is answered before anything else: it starts nothing, and the caller may have lost the first answer,
    // so it must not be told no whatever became of the admission or the limits since.
    if (yield* store((s: RunStore) => s.getRun(runId))) {
      yield* following(caller)
      return yield* taskOf(yield* ownRun(caller, runId))
    }
    const now = yield* admitted(job)
    if (!(yield* isClientAllowed(client, "a2a/call", resource(job, a2a, now.admitted), hops))) {
      return yield* bad(
        hops > MAX_HOPS
          ? `this call is ${hops} hops along: no more than ${MAX_HOPS}`
          : "this job takes no calls now: it needs a manager's admission"
      )
    }
    const nowMs = yield* Clock.currentTimeMillis
    if (buckets.take(`a2a:${job.id}:${client}`, a2a.ratePerMinute, nowMs) > 0) {
      return yield* busy("rate limit: try again shortly")
    }
    // A text is the value of the one string a job takes, when it takes just that.
    const [only, ...more] = Object.entries(a2a.input)
    const data = request.data ??
      (only && more.length === 0 && only[1] === "string" ? { [only[0]]: request.text } : undefined)
    const input = data && inputFrom(a2a, data)
    if (!input) {
      return yield* bad(`send data with ${Object.entries(a2a.input).map(([k, t]) => `${k}: ${t}`).join(", ")}`)
    }
    const unended = (yield* store((s: RunStore) => s.listUnendedRuns()))
      .filter((r) => r.tenant === job.tenant && isRunOf(job.id, r.id) && !ENDED.has(stateOf(r)))
    const going = unended.length < a2a.maxConcurrent
      ? unended
      : (yield* Effect.forEach(unended, current)).filter((r) => !ENDED.has(stateOf(r)))
    if (going.length >= a2a.maxConcurrent) return yield* busy("too many calls of this job are in progress")

    const startedAt = new Date(nowMs).toISOString()
    const controller = yield* ControllerTag
    const { started } = yield* controller.start(runId, {
      agentId: job.agentId,
      tenant: job.tenant,
      requester: `a2a:${client}`,
      input: { ...job.input, ...input },
      jobId: job.id,
      jobVersion: jobHash(job),
      release: runRelease(now.release),
      hops,
      ...(meta.maxTokens === undefined ? {} : { maxTotalTokens: meta.maxTokens })
    })
    // Kept at once, so the task can be read before a worker has reported it. A report that came first stays.
    yield* store((s: RunStore) =>
      s.insertRunIfAbsent({
        id: runId,
        tenant: job.tenant,
        agentId: job.agentId,
        status: "running",
        startedAt,
        requester: `a2a:${client}`,
        summary: {}
      })
    )
    if (started) {
      yield* store((s: AuditStore) =>
        s.appendAudit({
          runId,
          ts: startedAt,
          step: "job.started",
          outcome: `${job.id} by a2a:${client}, ${hops} ${hops === 1 ? "hop" : "hops"} along`
        })
      )
    }
    const run = yield* store((s: RunStore) => s.getRun(runId))
    return yield* run ? taskOf(run) : Effect.fail(new Unavailable({ cause: "the run was not kept" }))
  })

/**
 * Reading and cancelling need no admission, so a caller can still follow a task after the job changed. It does need the
 * job to still name it: taking a client off the list, or the `a2a` block off the job, ends its access.
 */
const following = ({ a2a, client, job }: Caller) =>
  Effect.gen(function*() {
    if (!(yield* isClientAllowed(client, "a2a/follow", resource(job, a2a, false), 0))) {
      return yield* Effect.fail(new NotFound())
    }
  })

/** A limit reached: the same call later may be taken. */
class Busy extends Data.TaggedError("Busy")<{ readonly reason: string }> {}

/** The program's typed refusals, said as the protocol says them. */
const asRefusal = <A, E, R>(program: Effect.Effect<A, E, R>) =>
  program.pipe(
    Effect.map((value) => ({ value })),
    Effect.catch((e) => {
      const refusal = e instanceof BadRequest
        ? new A2aRefusal("invalid", e.reason)
        : e instanceof Busy
        ? new A2aRefusal("busy", e.reason)
        : e instanceof NotFound
        ? new A2aRefusal("not_found", "no such task")
        : e instanceof Conflict
        ? new A2aRefusal("not_cancelable", e.reason)
        : undefined
      return refusal ? Effect.succeed({ refusal }) : Effect.fail(e)
    })
  )

/** What went wrong is for the operator's log; the caller is told only that it did. */
const logFailure = (d: A2aDeps, jobId: string, cause: unknown) =>
  d.api(Effect.logWarning(`a2a ${jobId}: a call failed`, cause)).catch(() => {})

const opsFor = (d: A2aDeps, caller: Caller, buckets: TokenBuckets, inTurn: InTurn): A2aOps => {
  const run = async <A, E>(program: Effect.Effect<A, E, ApiServices>): Promise<A> => {
    let out
    try {
      out = await d.api(asRefusal(program))
    } catch (e) {
      await logFailure(d, caller.job.id, e)
      throw new Error("temporarily unavailable")
    }
    if ("refusal" in out) throw out.refusal
    return out.value
  }
  return {
    // One at a time for a job, so calls arriving together are counted against its limit.
    send: (request) => inTurn(caller.job.id, () => run(send(caller, request, buckets))),
    get: (id) => run(following(caller).pipe(Effect.andThen(ownRun(caller, id)), Effect.flatMap(taskOf))),
    cancel: (id) =>
      run(Effect.gen(function*() {
        yield* following(caller)
        const found = yield* ownRun(caller, id)
        if (ENDED.has(stateOf(found))) return yield* Effect.fail(new Conflict({ reason: "the task has ended" }))
        if (ENDED.has(stateOf(yield* current(found)))) {
          return yield* Effect.fail(new Conflict({ reason: "the task has ended" }))
        }
        yield* (yield* ControllerTag).kill(found.id)
        const ts = new Date(yield* Clock.currentTimeMillis).toISOString()
        yield* store((s: AuditStore) =>
          s.appendAudit({ runId: found.id, ts, step: "kill", outcome: `requested by a2a:${caller.client}` })
        )
        // Still working until the worker says it stopped.
        return yield* taskOf(found)
      }))
  }
}

type InTurn = <A>(key: string, work: () => Promise<A>) => Promise<A>

/** Runs the work of one key after another. Within this process: several API instances could each let one more in. */
const turns = (): InTurn => {
  const last = new Map<string, Promise<unknown>>()
  return (key, work) => {
    const next = (last.get(key) ?? Promise.resolve()).then(work, work)
    last.set(key, next.catch(() => {}))
    return next
  }
}

export function createA2aRoutes(d: A2aDeps) {
  const buckets = d.buckets ?? new TokenBuckets()
  const inTurn = turns()
  const app = new Hono()

  /** The caller, or the answer that turns it away. An unknown job and a wrong token look the same. */
  const callerOf = async (c: Context, jobId: string): Promise<Caller | Response> => {
    try {
      const found = await d.api(Effect.gen(function*() {
        const job = yield* findJob(jobId)
        const client = job && (yield* clientOf(job.job.tenant, c.req.header("authorization"), d.secrets))
        return job && client !== undefined ? { client, job: job.job, a2a: job.a2a } : undefined
      }))
      if (found) return found
      c.header("www-authenticate", "Bearer")
      return c.json({ error: "unauthorized" }, 401)
    } catch (e) {
      await logFailure(d, jobId, e)
      return c.json({ error: "temporarily unavailable" }, 503)
    }
  }

  app.get("/a2a/:jobId/.well-known/agent-card.json", async (c) => {
    const caller = await callerOf(c, c.req.param("jobId"))
    if (caller instanceof Response) return caller
    const { a2a, client, job } = caller
    // Not only while the job can be called: a client reads the card to follow a task it started before.
    const open = await d.api(isClientAllowed(client, "a2a/follow", resource(job, a2a, false), 0))
      .catch((e) => logFailure(d, job.id, e))
    if (open === undefined) return c.json({ error: "temporarily unavailable" }, 503)
    if (!open) return c.json({ error: "forbidden" }, 403)
    const base = (d.publicUrl ?? new URL(c.req.url).origin).replace(/\/$/, "")
    return c.json(agentCard({
      name: job.name,
      description: job.description ?? job.name,
      url: `${base}/a2a/${job.id}`,
      version: jobHash(job),
      skill: { id: job.id, name: job.name, description: job.description ?? job.name }
    }))
  })

  app.post("/a2a/:jobId", async (c) => {
    const caller = await callerOf(c, c.req.param("jobId"))
    if (caller instanceof Response) return caller
    const text = await readCapped(c.req.raw, MAX_BODY)
    if (text === "too_large") return c.json({ error: "payload too large" }, 413)
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      return c.json({ error: "not JSON" }, 400)
    }
    return c.json(await serveRpc(opsFor(d, caller, buckets, inTurn), body, c.req.header("a2a-version")) as never)
  })
  return app
}
