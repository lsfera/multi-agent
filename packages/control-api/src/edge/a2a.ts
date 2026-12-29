import {
  type A2aList,
  type A2aOps,
  A2aRefusal,
  type A2aTask,
  agentCard,
  callableAt,
  ENDED,
  serveRpc
} from "@agent-platform/arc-a2a"
import type { SecretStore } from "@agent-platform/arc-config"
import { Clock, Data, Effect, Redacted, Schema } from "effect"
import { type Context, Hono } from "hono"
import { createHash, timingSafeEqual } from "node:crypto"
import { taskState } from "../domain/a2a-task"
import { isClientAllowed } from "../domain/authz"
import { BadRequest, Conflict, NotFound, Unavailable } from "../domain/errors"
import { runId as makeRunId } from "../domain/ids"
import { inputFrom, readCapped } from "../domain/input"
import { isJobId, type Job, type JobA2a, jobHash } from "../domain/jobs"
import { isAtWork } from "../domain/moves"
import { a2aRunId, isA2aRunOf } from "../domain/run-ids"
import type { Run } from "../domain/types"
import { type ApiServices, StoreTag } from "../service"
import {
  admissionStatus,
  ControllerTag,
  isQueueFull,
  jobBindingsHash,
  JobsTag,
  keepStarted,
  limitsOf,
  QUEUE_FULL,
  releaseOf,
  runRelease,
  ScopesTag,
  stopRun,
  store,
  tenantSources
} from "../service"
import { answerOf } from "../service/release-test"
import type { A2aTasksQuery, AuditStore, ConfigStore, DefinitionStore, MoveStore, RunStore } from "../store/store"
import { passOn } from "./pass-on"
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
  /** How many `ListTasks` a minute a client of a job has, in place of `LISTS_PER_MINUTE`. */
  listsPerMinute?: number | undefined
  /** How many `GetTask` a minute, in place of `GETS_PER_MINUTE`. */
  getsPerMinute?: number | undefined
  /** How long at most a `SendMessage` that waits is held, in place of `WAIT_MS`. */
  waitMs?: number | undefined
  /** How many calls at most wait at once, in place of `MAX_WAITING`. */
  maxWaiting?: number | undefined
  /** How many of them one client of a tenant may have, in place of `WAITING_PER_CLIENT`. */
  waitingPerClient?: number | undefined
  /** Aborted when this instance is told to stop: the waiting calls are answered then. */
  stopping?: AbortSignal | undefined
}

/**
 * How long a `SendMessage` waits for its task's end, counted from when the call arrived; then the task is given as it
 * stands, and the caller reads it again. The protocol has no such limit, but the gateway and the common balancers cut
 * a connection that says nothing for 60 s, and an approval by a person can take a day.
 */
const WAIT_MS = 50_000
/** Calls that wait at once in one process; one more is answered at once. */
const MAX_WAITING = 100
/** How many of them one client of a tenant may have, so that it cannot take them all. */
const WAITING_PER_CLIENT = 20
/** How long what is read when a wait ends may take: with `WAIT_MS` it stays under the 60 s of a gateway. */
const LAST_READ_MS = 3_000
/** How often a waiting call reads its run again. */
const POLL_MS = 1_000
const MAX_BODY = 64 * 1024
/**
 * Reads of tasks a minute, for each client of a job, in each API process. Each page of a list counts all of the client's
 * tasks, 0.2 to 0.4 s with 400,000 of them: at one a second on average, one client keeps less than half of one database
 * connection busy.
 */
const LISTS_PER_MINUTE = 60
/**
 * Reading one task costs little, and a caller reads each of its tasks until it ends, ours after 1 s, 2 s, 4 s and so on:
 * ten a second leaves room for many tasks at once.
 */
const GETS_PER_MINUTE = 600
/** A page with answers reads the record of each of its runs, which can be large: fewer of them, a few at a time. */
const MAX_WITH_ARTIFACTS = 20
const ARTIFACT_READS = 4
const CARD = "/.well-known/agent-card.json"
/** How long a call may take that is passed on: a little longer than it may take where it goes. */
const PASS_ON_SECONDS = 65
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
    const made = isJobId(jobId) ? (yield* store((s: DefinitionStore) => s.getJobDefinition(jobId)))?.job : undefined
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

/** The caller of this job that the header names, as things are now. None: no such job, or not a token of a client. */
const identify = (jobId: string, authorization: string | undefined, secrets: SecretStore) =>
  Effect.gen(function*() {
    const found = yield* findJob(jobId)
    const client = found && (yield* clientOf(found.job.tenant, authorization, secrets))
    return found && client !== undefined ? { client, job: found.job, a2a: found.a2a } : undefined
  })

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
const runIdOf = ({ client, job }: Caller, messageId: string) =>
  a2aRunId(job.id, `${job.tenant}\0${client}\0${messageId}`)

/**
 * The run as it stands. Its workflow can end without a report (it could not start, or was ended in Temporal), which
 * would leave the task at work for ever and hold one of the job's places. Such a run is a person's to look at.
 */
const current = (run: Run) =>
  Effect.gen(function*() {
    if (ENDED.has(taskState(run)) || (yield* (yield* ControllerTag).isOpen(run.id, run.tenant))) return run
    // It may have reported its end while we asked.
    const read = yield* store((s: RunStore) => s.getRun(run.id))
    if (!read || ENDED.has(taskState(read))) return read ?? run
    const lost: Run = { ...read, status: "failed", outcome: "escalated" }
    yield* store((s: RunStore) => s.upsertRun(lost))
    const ts = new Date(yield* Clock.currentTimeMillis).toISOString()
    yield* store((s: AuditStore) =>
      s.appendAudit({ runId: run.id, ts, step: "finish", outcome: "escalated: ended without a report" })
    )
    return lost
  })

/** The caller's tasks of this job, and no one else's. */
const listOwn = (
  { client, job }: Caller,
  query: Pick<A2aTasksQuery, "state" | "runId" | "since" | "after" | "limit">
) => store((s: RunStore) => s.listA2aTasks({ tenant: job.tenant, job: job.id, requester: `a2a:${client}`, ...query }))

/** A run as a task that has stood so since `at`, with its answer when that is wanted and it has one. */
const asTask = (run: Run, at: string, answered: boolean) =>
  Effect.gen(function*() {
    const state = taskState(run)
    const output = answered && state === "completed"
      ? answerOf(yield* store((s: RunStore) => s.listRunEvents(run.id)))
      : undefined
    return {
      id: run.id,
      contextId: run.id,
      state,
      status: run.outcome ?? run.status,
      ...(output ? { output } : {}),
      at
    } satisfies A2aTask
  })

/** One of the caller's own, as it is on record. */
const recorded = (caller: Caller, id: Run["id"]) =>
  Effect.gen(function*() {
    // Read as a list reads it, so both say the same time.
    const [found] = (yield* listOwn(caller, { runId: id, limit: 1 })).tasks
    return yield* found ? asTask(found.run, found.at, true) : Effect.fail(new NotFound())
  })

/** One of the caller's own, as it stands: a run that ended without a report is found out here. */
const taskOf = (caller: Caller, stored: Run) => Effect.flatMap(current(stored), ({ id }) => recorded(caller, id))

/** Where a page ended, as its token carries it: the status time and id of its last task. */
const Cursor = Schema.fromJsonString(Schema.Tuple([
  Schema.String.check(Schema.isPattern(/^(?!0000)\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u)),
  Schema.String
]))

const pageTokenOf = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url")

/** Not the 30th of February, which a date would quietly take for a day in March. */
const isTime = (at: string) => !Number.isNaN(Date.parse(at)) && new Date(at).toISOString() === at

/** A token only says where in the caller's own tasks to go on: the query is bound to the caller all the same. */
const cursorOf = (job: Job, token: string) =>
  Schema.decodeUnknownEffect(Cursor)(Buffer.from(token, "base64url").toString("utf8")).pipe(
    Effect.filterOrFail(([at, id]) => isTime(at) && isA2aRunOf(job.id, id)),
    Effect.map(([at, id]) => ({ at, id })),
    Effect.mapError(() => new BadRequest({ reason: "the pageToken is not one this server gave" }))
  )

/** What is on record: unlike `GetTask`, a list does not ask Temporal about each run. */
const list = (caller: Caller, request: A2aList) =>
  Effect.gen(function*() {
    const after = request.pageToken === undefined ? undefined : yield* cursorOf(caller.job, request.pageToken)
    const pageSize = request.artifacts ? Math.min(request.pageSize, MAX_WITH_ARTIFACTS) : request.pageSize
    const { contextId, state } = request
    // A task here asks its caller for nothing, and its context is its own id, so another context has no task here.
    if (
      state === "other" || state === "input_required" ||
      (contextId !== undefined && !isA2aRunOf(caller.job.id, contextId))
    ) {
      return { tasks: [], nextPageToken: "", pageSize, totalSize: 0 }
    }
    const found = yield* listOwn(caller, {
      state,
      runId: contextId === undefined ? undefined : makeRunId(contextId),
      since: request.since,
      after,
      limit: pageSize + 1
    })
    const page = found.tasks.slice(0, pageSize)
    const last = page.at(-1)
    return {
      tasks: yield* Effect.forEach(page, (t) => asTask(t.run, t.at, request.artifacts), {
        concurrency: ARTIFACT_READS
      }),
      nextPageToken: last && found.tasks.length > pageSize ? pageTokenOf(last.at, last.run.id) : "",
      pageSize,
      totalSize: found.total
    }
  })

/** The caller's own task of this job. Another's looks like one that does not exist. */
const ownRun = ({ client, job }: Caller, id: string) =>
  Effect.gen(function*() {
    const run = isA2aRunOf(job.id, id) ? yield* store((s: RunStore) => s.getRun(makeRunId(id))) : undefined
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
      return yield* taskOf(caller, yield* ownRun(caller, runId))
    }
    // What is under way can be followed and cancelled; a new task waits until the tenant works again, here or elsewhere.
    if (!isAtWork(yield* store((s: MoveStore) => s.getMove(job.tenant)))) {
      return yield* busy("this job takes no calls for now: try again later")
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
    if (buckets.take(`a2a:${job.tenant}/${job.id}:${client}`, a2a.ratePerMinute, nowMs) > 0) {
      return yield* busy(RATE_LIMITED)
    }
    // A text is the value of the one string a job takes, when it takes just that.
    const [only, ...more] = Object.entries(a2a.input)
    const data = request.data ??
      (only && more.length === 0 && only[1] === "string" ? { [only[0]]: request.text } : undefined)
    const input = data && inputFrom(a2a, data)
    if (!input) {
      return yield* bad(`send data with ${Object.entries(a2a.input).map(([k, t]) => `${k}: ${t}`).join(", ")}`)
    }
    const unended = (yield* store((s: RunStore) => s.listUnendedRuns(job.tenant, job.id)))
      .filter((r) => isA2aRunOf(job.id, r.id) && !ENDED.has(taskState(r)))
    const going = unended.length < a2a.maxConcurrent
      ? unended
      : (yield* Effect.forEach(unended, current)).filter((r) => !ENDED.has(taskState(r)))
    if (going.length >= a2a.maxConcurrent) return yield* busy("too many calls of this job are in progress")
    const limits = limitsOf(yield* ScopesTag, job.tenant, job)
    if (yield* store((s: RunStore) => isQueueFull(s, job.tenant, limits))) return yield* busy(QUEUE_FULL)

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
    yield* keepStarted(
      { id: runId, tenant: job.tenant, agentId: job.agentId, startedAt, requester: `a2a:${client}` },
      limits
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
    return yield* run ? taskOf(caller, run) : Effect.fail(new Unavailable({ cause: "the run was not kept" }))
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

const RATE_LIMITED = "rate limit: try again shortly"

/** A limit reached: the same call later may be taken. */
class Busy extends Data.TaggedError("Busy")<{ readonly reason: string }> {}

/** One of so many a minute of this kind for the caller of this job, or a refusal. */
const paced = ({ client, job }: Caller, kind: "list" | "get", perMinute: number, buckets: TokenBuckets) =>
  Effect.flatMap(
    Clock.currentTimeMillis,
    (now) =>
      buckets.take(`a2a-${kind}:${job.tenant}/${job.id}:${client}`, perMinute, now) > 0
        ? Effect.fail(new Busy({ reason: RATE_LIMITED }))
        : Effect.void
  )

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

/**
 * The task once its run has ended, or as it stands when `cut` comes first or `until` is reached. Reads the store only,
 * never Temporal, holds no lock or connection in between, and ends on time whether or not the store answers: the
 * polling stops at `until`, and what is read after it has `LAST_READ_MS`. Before the answer is given the caller is
 * looked up again, as a new `GetTask` would: one that may no longer follow the task is told there is none. The run is
 * started by now, so a read that fails or hangs does not lose the caller its task: it gets it as last read, or as it
 * knew it from the start while it is not known that it may still follow.
 */
const awaited = (caller: Caller, task: A2aTask, { authorization, cut, until }: Patience, secrets: SecretStore) => {
  const id = makeRunId(task.id)
  let run: Run | undefined
  let known = task
  const polled = Effect.gen(function*() {
    while (true) {
      run = (yield* store((s: RunStore) => s.getRun(id))) ?? run
      const left = until - (yield* Clock.currentTimeMillis)
      if (!run || ENDED.has(taskState(run)) || left <= 0) return
      yield* Effect.sleep(Math.min(left, POLL_MS))
    }
  })
  const timeUp = Effect.flatMap(Clock.currentTimeMillis, (now) => Effect.sleep(Math.max(0, until - now)))
  const answer = Effect.gen(function*() {
    const now = yield* identify(caller.job.id, authorization, secrets)
    if (!now || now.client !== caller.client || now.job.tenant !== caller.job.tenant) {
      return yield* Effect.fail(new NotFound())
    }
    yield* following(now)
    // An end is not told from here: a completed task without its answer would lose the caller the answer.
    if (run && !ENDED.has(taskState(run))) {
      known = { ...task, state: taskState(run), status: run.outcome ?? run.status }
    }
    return yield* recorded(now, id)
  })
  const failed = (e: unknown) => Effect.logWarning("a2a: waiting for a task failed", e)
  return Effect.raceFirst(polled, Effect.raceFirst(cut, timeUp)).pipe(
    Effect.catch(failed),
    Effect.catchDefect(failed),
    Effect.andThen(
      answer.pipe(
        Effect.timeout(LAST_READ_MS),
        Effect.catch((e) => e instanceof NotFound ? Effect.fail(e) : failed(e).pipe(Effect.map(() => known))),
        Effect.catchDefect((e) => failed(e).pipe(Effect.map(() => known)))
      )
    )
  )
}

/**
 * The places of the calls that wait in this process, so many in all and for one client. What a call gets ends when its
 * wait must: at once when there is no place or the instance is stopping, else when it is told to stop or the caller goes
 * away.
 */
const waitingPlaces = (max: number, share: number, stopping: AbortSignal | undefined) => {
  /** Each waiting call's way to end it, and whose it is. */
  const waiting = new Map<() => void, string>()
  stopping?.addEventListener("abort", () => {
    for (const end of waiting.keys()) end()
  }, { once: true })
  return (whose: string, gone: AbortSignal): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (stopping?.aborted || gone.aborted || waiting.size >= max) return Effect.void
      if ([...waiting.values()].filter((other) => other === whose).length >= share) return Effect.void
      let end = () => {}
      return Effect.callback<void>((resume) => {
        end = () => resume(Effect.void)
        waiting.set(end, whose)
        gone.addEventListener("abort", end, { once: true })
      }).pipe(Effect.ensuring(Effect.sync(() => {
        waiting.delete(end)
        gone.removeEventListener("abort", end)
      })))
    })
}

/** What a call that waits is held to: how long at most, what ends it sooner, and the token it came with. */
interface Patience {
  readonly until: number
  readonly cut: Effect.Effect<void>
  readonly authorization: string | undefined
}

const opsFor = (d: A2aDeps, caller: Caller, buckets: TokenBuckets, patience: Patience): A2aOps => {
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
    send: async (request) => {
      // One at a time for a job, so calls arriving together are counted against its limit.
      const task = await run(inTurn(caller.job, send(caller, request, buckets)))
      // A caller that says how far along it is (`hops`) is answered at once: platforms like this one always say it and
      // read the task again. Those from before 2026-12-29 do not ask for an answer at once and give a request up after
      // 20 s, which ends their run `escalated`. So platforms can still be updated in any order.
      if (!request.waits || request.metadata.hops !== undefined || ENDED.has(task.state)) return task
      // Outside the job's turn: the other calls of the job go on meanwhile.
      return run(awaited(caller, task, patience, d.secrets))
    },
    // Who may follow is said first, and the rate before anything of a task is read: a refusal says nothing of any.
    get: (id) =>
      run(
        following(caller).pipe(
          Effect.andThen(paced(caller, "get", d.getsPerMinute ?? GETS_PER_MINUTE, buckets)),
          Effect.andThen(ownRun(caller, id)),
          Effect.flatMap((r) => taskOf(caller, r))
        )
      ),
    list: (request) =>
      run(
        following(caller).pipe(
          Effect.andThen(paced(caller, "list", d.listsPerMinute ?? LISTS_PER_MINUTE, buckets)),
          Effect.andThen(list(caller, request))
        )
      ),
    cancel: (id) =>
      run(Effect.gen(function*() {
        yield* following(caller)
        const found = yield* ownRun(caller, id)
        if (ENDED.has(taskState(found))) return yield* Effect.fail(new Conflict({ reason: "the task has ended" }))
        if (ENDED.has(taskState(yield* current(found)))) {
          return yield* Effect.fail(new Conflict({ reason: "the task has ended" }))
        }
        yield* stopRun(found, `requested by a2a:${caller.client}`)
        // Still working until the worker says it stopped.
        return yield* taskOf(caller, found)
      }))
  }
}

/** The work of one job after another, across API instances, so calls arriving together are counted against its limit. */
const inTurn = <A, E, R>(job: Job, work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(StoreTag, (s) => s.withLock(`a2a:${job.tenant}/${job.id}`, Effect.timeout(work, "60 seconds")))

/** The protocol's version, as the header says it, or else the address (`?A2A-Version=1.0`): a name in any case. */
const versionOf = (c: Context): string | undefined =>
  c.req.header("a2a-version") ??
    [...new URL(c.req.url).searchParams].find(([name]) => name.toLowerCase() === "a2a-version")?.[1]

/** Does `If-None-Match` name this tag? It may be `*` or a list, and compares weakly (RFC 9110, 13.1.2). */
const isHeld = (header: string | undefined, etag: string): boolean =>
  header?.trim() === "*" || (header?.match(/"[^"]*"/g)?.includes(etag) ?? false)

export function createA2aRoutes(d: A2aDeps) {
  const buckets = d.buckets ?? new TokenBuckets()
  const app = new Hono()
  const cutFor = waitingPlaces(d.maxWaiting ?? MAX_WAITING, d.waitingPerClient ?? WAITING_PER_CLIENT, d.stopping)

  const addressOf = (c: Context, jobId: string) =>
    `${(d.publicUrl ?? new URL(c.req.url).origin).replace(/\/$/, "")}/a2a/${jobId}`

  /** Calls for a tenant that has moved go on to where it works now: whose they are is for that place to say. */
  app.use("/a2a/:jobId/*", async (c, next) => {
    const jobId = c.req.param("jobId")
    let to: string | undefined
    try {
      to = await d.api(Effect.gen(function*() {
        const tenant = (yield* findJob(jobId))?.job.tenant
        const move = tenant && (yield* store((s: MoveStore) => s.getMove(tenant)))
        return move && move.state === "moved" ? move.to : undefined
      }))
    } catch (e) {
      await logFailure(d, jobId, e)
      return c.json({ error: "temporarily unavailable" }, 503)
    }
    if (to === undefined) return next()
    const body = c.req.method === "GET" || c.req.method === "HEAD" ? undefined : await readCapped(c.req.raw, MAX_BODY)
    if (body === "too_large") return c.json({ error: "payload too large" }, 413)
    // The card says where to call. A caller that was given this address sends its token to no other, so it stays this one.
    const saying = c.req.path.endsWith(CARD) ? (card: string) => callableAt(card, addressOf(c, jobId)) : undefined
    const cut = { gone: c.req.raw.signal, stopping: d.stopping }
    return passOn(c, { to, seconds: PASS_ON_SECONDS, body, saying, cut })
  })

  /** The caller, or the answer that turns it away. An unknown job and a wrong token look the same. */
  const callerOf = async (c: Context, jobId: string): Promise<Caller | Response> => {
    try {
      const found = await d.api(identify(jobId, c.req.header("authorization"), d.secrets))
      if (found) return found
      c.header("www-authenticate", "Bearer")
      return c.json({ error: "unauthorized" }, 401)
    } catch (e) {
      await logFailure(d, jobId, e)
      return c.json({ error: "temporarily unavailable" }, 503)
    }
  }

  app.get(`/a2a/:jobId${CARD}`, async (c) => {
    const caller = await callerOf(c, c.req.param("jobId"))
    if (caller instanceof Response) return caller
    const { a2a, client, job } = caller
    // Not only while the job can be called: a client reads the card to follow a task it started before.
    const open = await d.api(isClientAllowed(client, "a2a/follow", resource(job, a2a, false), 0))
      .catch((e) => logFailure(d, job.id, e))
    if (open === undefined) return c.json({ error: "temporarily unavailable" }, 503)
    if (!open) return c.json({ error: "forbidden" }, 403)
    const card = JSON.stringify(agentCard({
      name: job.name,
      description: job.description ?? job.name,
      url: addressOf(c, job.id),
      version: jobHash(job),
      skill: { id: job.id, name: job.name, description: job.description ?? job.name }
    }))
    // Kept by the caller alone, as who may read it is decided for each, and not for long: a client can be taken off the
    // job. Only a caller that was let in gets this far, so no refusal ever turns into "not modified".
    const headers = {
      "cache-control": "private, max-age=60",
      vary: "Authorization",
      etag: `"${sha(card).toString("hex")}"`
    }
    if (isHeld(c.req.header("if-none-match"), headers.etag)) return c.body(null, 304, headers)
    return c.body(card, 200, { ...headers, "content-type": "application/json" })
  })

  app.post("/a2a/:jobId", async (c) => {
    const arrived = Date.now()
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
    const patience = {
      until: arrived + (d.waitMs ?? WAIT_MS),
      cut: cutFor(`${caller.job.tenant}\0${caller.client}`, c.req.raw.signal),
      authorization: c.req.header("authorization")
    }
    return c.json(await serveRpc(opsFor(d, caller, buckets, patience), body, versionOf(c)) as never)
  })
  return app
}
