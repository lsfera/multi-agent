import {
  connectionTo,
  isNamespacePerTenant,
  renewal,
  type RunInput,
  type TemporalAccess,
  tenantNamespace,
  tenantQueue
} from "@agent-platform/arc-runtime"
import {
  type ApprovalId,
  type JobId,
  ReadCardResultSchema,
  type Recording,
  type RunId,
  RunIdSchema,
  type TenantId,
  TriedOperationSchema
} from "@agent-platform/contracts"
import {
  Client,
  Connection,
  ScheduleNotFoundError,
  ScheduleOverlapPolicy,
  WorkflowExecutionAlreadyStartedError,
  WorkflowFailedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError
} from "@temporalio/client"
import { Data, Effect, Schema, type Scope } from "effect"
import { randomUUID } from "node:crypto"
import type { RunController, RunRelease, ScheduledJob, ScheduleState } from "../domain/controller"
import { SchedulesNotSet, Unavailable } from "../domain/errors"
import { everyMs, type Job, jobHash } from "../domain/jobs"

export type { RunController, ScheduledJob, ScheduleState }

/** A call to Temporal; any failure is `Unavailable`. */
const call = <A>(f: () => Promise<A>) => Effect.tryPromise({ try: f, catch: (cause) => new Unavailable({ cause }) })
const attempt = (f: () => Promise<unknown>) => Effect.asVoid(call(f))

/** The one Temporal failure the controller treats as an answer. */
class NoSchedule extends Data.TaggedError("NoSchedule")<{}> {}
/** A start with an id that was used before: not run again. */
class AlreadyStarted extends Data.TaggedError("AlreadyStarted")<{}> {}
/** Asked of the tenant's workers, and nothing came of it. */
class NoAnswer extends Data.TaggedError("NoAnswer")<{}> {}

/**
 * The workflow of a run. A tenant's queue also has its people's test calls (`tryOperation`) and readings of a card
 * (`readCard`), which are no runs.
 */
const RUN = "agentRun"
/**
 * How long a test call, or the reading of a card, may take: a worker that sleeps is started for it, and the gateway
 * waits a minute.
 */
const TRY_FOR = "40 seconds"

/** Schedule calls run this many at a time, in each namespace; and as many namespaces are looked at together. */
const SCHEDULE_CONCURRENCY = 4

/**
 * What this platform's schedules are called, so platforms that share a Temporal namespace (SCHEDULE_SCOPE) leave each
 * other's alone: reconciling deletes every schedule of its own that no job wants.
 */
const schedulePrefix = (scope: string | undefined) => {
  if (scope === undefined || scope === "") return "job-"
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(scope)) throw new Error(`not a schedule scope: ${scope}`)
  return `@${scope}.job-`
}
const overlap = {
  skip: ScheduleOverlapPolicy.SKIP,
  buffer_one: ScheduleOverlapPolicy.BUFFER_ONE,
  allow_all: ScheduleOverlapPolicy.ALLOW_ALL
} as const

/** A scheduled run is requested by the schedule itself, never by a human, so separation of duties still applies to whoever approves it. */
export const scheduleRequester = (jobId: JobId) => `schedule:${jobId}`

const scheduleDefinition = (
  { job, approvalWaivers, release }: ScheduledJob,
  s: NonNullable<ScheduledJob["job"]["schedule"]>,
  queueBase: string,
  prefix: string
) => {
  // A job is validated to have exactly one of cron or every; none is a fault here, not a schedule that never fires.
  const spec = s.cron !== undefined
    ? { cronExpressions: [s.cron], timezone: s.timezone }
    : s.every !== undefined
    ? { intervals: [{ every: everyMs(s.every) }], timezone: s.timezone }
    : undefined
  return spec && {
    spec,
    action: {
      type: "startWorkflow" as const,
      workflowType: RUN,
      taskQueue: tenantQueue(queueBase, job.tenant),
      workflowId: `${prefix}${job.id}`,
      args: [{
        agentId: job.agentId,
        tenant: job.tenant,
        requester: scheduleRequester(job.id),
        input: job.input,
        jobId: job.id,
        jobVersion: jobHash(job),
        release,
        approvalWaivers: [...approvalWaivers]
      }]
    },
    policies: { overlap: overlap[s.overlap] }
  }
}

/** A namespace, and whose runs are in it: one tenant's, or everyone's. */
interface Space {
  readonly client: Client
  readonly namespace: string
  readonly serves: (tenant: TenantId) => boolean
  readonly tenant?: TenantId
}

/**
 * The namespaces of a `TEMPORAL_NAMESPACE` (`tenantNamespace`), over one connection. With one per tenant, only the
 * tenants named when the API starts have one: making it is part of adding a tenant, and a run is never started in a
 * namespace nobody made. Throws on a name that cannot be one.
 */
const spacesOf = (connection: Connection, pattern: string, tenants: readonly TenantId[]) => {
  if (!isNamespacePerTenant(pattern)) {
    const namespace = tenantNamespace(pattern, "")
    const shared: Space = { client: new Client({ connection, namespace }), namespace, serves: () => true }
    return { all: [shared], of: (_: TenantId) => Effect.succeed(shared) }
  }
  const own = new Map(tenants.map((tenant): [TenantId, Space] => {
    const namespace = tenantNamespace(pattern, tenant)
    const client = new Client({ connection, namespace })
    return [tenant, { client, namespace, serves: (t) => t === tenant, tenant }]
  }))
  return {
    all: [...own.values()],
    of: (tenant: TenantId) => {
      const space = own.get(tenant)
      return space
        ? Effect.succeed(space)
        : Effect.fail(
          new Unavailable({
            cause: `tenant ${tenant} has no Temporal namespace: it is not in scopes.json`,
            lasting: true
          })
        )
    }
  }
}

const CLOSED: ReadonlySet<string> = new Set(["COMPLETED", "FAILED", "CANCELLED", "TERMINATED", "TIMED_OUT"])

/** The run's workflow as Temporal has it; none when it knows no such run. */
const workflowOf = (client: Client, runId: RunId) =>
  call(() =>
    client.workflow.getHandle(runId).describe().catch((e: unknown) => {
      if (e instanceof WorkflowNotFoundError) return undefined
      throw e
    })
  )

/**
 * How long a namespace has to say which schedules it has, what state one is in, or to pause or resume one. All three are
 * asked with the lock `schedules` held, which a person's pause waits for, whoever's it is, and the SDK alone tries for far
 * longer, or waits for ever. One that refuses, and is not silent, may take some seconds more: the SDK's last wait between
 * two tries goes on past the deadline.
 */
const SCHEDULE_TIMEOUT_MS = 10_000
/** How often a person's pause or resume is told to Temporal before it is said to have failed. */
const PAUSE_TRIES = 3

/** Makes the schedules of one namespace match `jobs`, all of its tenants'. Returns the jobs whose schedule was not set. */
const syncSpace = (client: Client, jobs: readonly ScheduledJob[], queueBase: string, prefix: string) =>
  Effect.gen(function*() {
    // Asked first: a namespace that does not answer is said once, not once for each of its jobs.
    const found = yield* call(() =>
      client.connection.withDeadline(Date.now() + SCHEDULE_TIMEOUT_MS, async () => {
        const ids: string[] = []
        for await (const f of client.schedule.list()) ids.push(f.scheduleId)
        return ids
      })
    ).pipe(
      // The gRPC deadline ends a try, not the SDK's waits between its tries, which go on past it.
      Effect.timeoutOrElse({
        duration: SCHEDULE_TIMEOUT_MS,
        orElse: () => Effect.fail(new Unavailable({ cause: "Temporal did not say which schedules it has" }))
      })
    )
    const wanted = new Map<string, { scheduled: ScheduledJob; schedule: NonNullable<Job["schedule"]> }>(
      jobs.flatMap((j) =>
        j.job.schedule ? [[`${prefix}${j.job.id}`, { scheduled: j, schedule: j.job.schedule }] as const] : []
      )
    )
    // One job's schedule that cannot be set must not stop the others: each is tried, and the failures reported once
    // all are done (the caller tries again later).
    const failed: Job[] = []
    yield* Effect.forEach(wanted, ([id, { scheduled, schedule }]) => {
      const def = scheduleDefinition(scheduled, schedule, queueBase, prefix)
      if (!def) {
        failed.push(scheduled.job)
        return Effect.logError(`job ${scheduled.job.id}: schedule has no cron or every`)
      }
      return Effect.tryPromise({
        // keep paused/running as the operators left it
        try: () => client.schedule.getHandle(id).update((prev) => ({ ...def, state: prev.state })),
        catch: (cause) => cause instanceof ScheduleNotFoundError ? new NoSchedule() : new Unavailable({ cause })
      }).pipe(
        Effect.catchTag("NoSchedule", () =>
          attempt(() =>
            client.schedule.create({
              scheduleId: id,
              ...def,
              state: { paused: scheduled.paused ?? schedule.startPaused ?? false, note: "created from git" }
            })
          )),
        Effect.catch((e) =>
          Effect.sync(() => failed.push(scheduled.job)).pipe(
            Effect.andThen(Effect.logError(`the schedule of job ${scheduled.job.id} cannot be set`, e))
          )
        )
      )
    }, { concurrency: SCHEDULE_CONCURRENCY, discard: true })
    yield* Effect.forEach(
      found.filter((id) => id.startsWith(prefix) && !wanted.has(id)),
      (id) =>
        attempt(() =>
          client.schedule.getHandle(id).delete().catch((e: unknown) => {
            // Temporal's list lags, so it may name one that is already gone: that is what was wanted.
            if (!(e instanceof ScheduleNotFoundError)) throw e
          })
        ),
      { concurrency: SCHEDULE_CONCURRENCY, discard: true }
    )
    return failed
  })

/** Within what a readiness check waits (health.ts), so that which tenant's did not answer is still said. */
const ASK_TIMEOUT_MS = 1_500

/** Asks about a namespace: what a credential is needed for, unlike the server's own version, which anyone is told. */
const describe = (connection: Connection, namespace: string) =>
  call(() =>
    connection.withDeadline(
      Date.now() + ASK_TIMEOUT_MS,
      () => connection.workflowService.describeNamespace({ namespace })
    )
  )

/**
 * Whether any tenant's namespace answers. One that does not is that tenant's trouble: its runs cannot be started or
 * stopped, and the others' can, so it is said in the log (once, not at every probe) and the instance stays ready.
 */
const pingOf = (connection: Connection, spaces: readonly Space[]) => {
  let silent = ""
  return Effect.gen(function*() {
    const failed: Array<{ who: string; e: Unavailable }> = []
    yield* Effect.forEach(
      spaces,
      (s) =>
        describe(connection, s.namespace).pipe(
          Effect.catch((e) => Effect.sync(() => failed.push({ who: s.tenant ?? s.namespace, e })))
        ),
      { concurrency: "unbounded", discard: true }
    )
    const [first] = failed
    const now = failed.map((f) => f.who).sort().join(", ")
    if (now !== silent) {
      silent = now
      yield* first
        ? Effect.logWarning(`the Temporal namespace of ${now} does not answer`, first.e)
        : Effect.logInfo("every Temporal namespace answers again")
    }
    if (first && failed.length === spaces.length) return yield* Effect.fail(first.e)
  })
}

/** Temporal's two kinds of queue under one name: what a workflow is to do next, and the calls it makes. */
const QUEUE_KINDS = [1, 2] as const

/** `queueBase`: each tenant's runs go on `<queueBase>.<tenant>`, which only that tenant's workers poll. */
const overSpaces = (
  connection: Connection,
  spaces: ReturnType<typeof spacesOf>,
  queueBase: string,
  prefix: string
): RunController => {
  const clientOf = (tenant: TenantId) => Effect.map(spaces.of(tenant), (s) => s.client)
  const signal = (runId: RunId, tenant: TenantId, name: "approval" | "message" | "kill" | "turn", ...args: unknown[]) =>
    Effect.flatMap(clientOf(tenant), (c) => attempt(() => c.workflow.getHandle(runId).signal(name, ...args)))
  const found = (runId: RunId, tenant: TenantId) => Effect.flatMap(clientOf(tenant), (c) => workflowOf(c, runId))
  const ping = pingOf(connection, spaces.all)
  return {
    ping: () => ping,
    deliverApproval: (runId, d) => signal(runId, d.tenant, "approval", d),
    kill: (runId, tenant) => signal(runId, tenant, "kill"),
    deliverTurn: (runId, tenant) => signal(runId, tenant, "turn"),
    deliverMessage: (runId, tenant, m) => signal(runId, tenant, "message", m),
    // Only what is known to be over is not open: a paused one, or a status this client does not know, is still going.
    isOpen: (runId, tenant) => Effect.map(found(runId, tenant), (w) => w !== undefined && !CLOSED.has(w.status.name)),
    isRunOf: (runId, tenant) =>
      Effect.map(found(runId, tenant), (w) => w?.type === RUN && w.taskQueue === tenantQueue(queueBase, tenant)),
    openRuns: (tenant) =>
      Effect.flatMap(clientOf(tenant), (client) =>
        call(async () => {
          const ids: RunId[] = []
          const queue = tenantQueue(queueBase, tenant)
          const query = `WorkflowType = '${RUN}' AND ExecutionStatus = 'Running' AND TaskQueue = '${queue}'`
          for await (const w of client.workflow.list({ query })) ids.push(RunIdSchema.make(w.workflowId))
          return ids
        })),
    hasWaitingWork: (tenant) =>
      Effect.flatMap(spaces.of(tenant), ({ namespace }) =>
        call(async () => {
          const taskQueue = { name: tenantQueue(queueBase, tenant) }
          const counts = await Promise.all(
            QUEUE_KINDS.map((taskQueueType) =>
              connection.workflowService.describeTaskQueue({ namespace, taskQueue, taskQueueType, reportStats: true })
            )
          )
          return counts.some(({ stats }) => {
            // An older server does not count. Taken for nothing, it would let every worker sleep for ever.
            if (!stats) throw new Error("this Temporal does not say what waits in a queue")
            return Number(stats.approximateBacklogCount ?? 0) > 0
          })
        })),
    tryOperation: (asked) =>
      Effect.flatMap(clientOf(asked.tenant), (client) =>
        Effect.tryPromise({
          try: () =>
            client.workflow.execute("tryOperation", {
              taskQueue: tenantQueue(queueBase, asked.tenant),
              workflowId: `try-${randomUUID()}`,
              workflowExecutionTimeout: TRY_FOR,
              args: [asked]
            }),
          catch: (cause) => cause instanceof WorkflowFailedError ? new NoAnswer() : new Unavailable({ cause })
        })).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(TriedOperationSchema)),
          Effect.catchTags({
            NoAnswer: () => Effect.succeed({ ok: false as const, reason: "unanswered" as const }),
            SchemaError: (cause) => Effect.fail(new Unavailable({ cause, lasting: true }))
          })
        ),
    readCard: (asked) =>
      Effect.flatMap(clientOf(asked.tenant), (client) =>
        Effect.tryPromise({
          try: () =>
            client.workflow.execute("readCard", {
              taskQueue: tenantQueue(queueBase, asked.tenant),
              workflowId: `card-${randomUUID()}`,
              workflowExecutionTimeout: TRY_FOR,
              args: [asked]
            }),
          catch: (cause) => cause instanceof WorkflowFailedError ? new NoAnswer() : new Unavailable({ cause })
        })).pipe(
          // What the worker answers is decoded, so nothing it was not meant to say reaches the console.
          Effect.flatMap(Schema.decodeUnknownEffect(ReadCardResultSchema)),
          Effect.catchTags({
            NoAnswer: () => Effect.succeed({ ok: false as const, reason: "unanswered" as const }),
            SchemaError: (cause) => Effect.fail(new Unavailable({ cause, lasting: true }))
          })
        ),
    // REJECT_DUPLICATE: a second start with the same id is not run again, even after the first finished (retention permitting).
    start: (runId, input) =>
      Effect.flatMap(clientOf(input.tenant), (client) => Effect.tryPromise({
        try: () =>
          client.workflow.start(RUN, {
            taskQueue: tenantQueue(queueBase, input.tenant),
            workflowId: runId,
            args: [input],
            workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE
          }),
        catch: (cause) =>
          cause instanceof WorkflowExecutionAlreadyStartedError ? new AlreadyStarted() : new Unavailable({ cause })
      })).pipe(
        Effect.as({ started: true }),
        Effect.catchTag("AlreadyStarted", () => Effect.succeed({ started: false }))
      ),
    syncSchedules: (jobs, tenant) =>
      Effect.gen(function*() {
        const theirs = tenant === undefined ? spaces.all : [yield* spaces.of(tenant)]
        const behind = new Set<TenantId>()
        const what: string[] = []
        const unanswered: Unavailable[] = []
        yield* Effect.forEach(
          theirs,
          (s) =>
            syncSpace(s.client, jobs.filter((j) => s.serves(j.job.tenant)), queueBase, prefix).pipe(
              Effect.map((failed) => {
                for (const j of failed) behind.add(j.tenant)
                what.push(...failed.map((j) => j.id))
              }),
              Effect.catch((e) =>
                Effect.gen(function*() {
                  unanswered.push(e)
                  if (s.tenant === undefined) return
                  behind.add(s.tenant)
                  what.push(`any job of ${s.tenant}`)
                  yield* Effect.logError(`the Temporal namespace of ${s.tenant} does not answer`, e)
                })
              )
            ),
          { concurrency: SCHEDULE_CONCURRENCY, discard: true }
        )
        const [first] = unanswered
        if (first && unanswered.length === theirs.length) return yield* Effect.fail(first)
        // A tenant with jobs and no namespace: only where each has its own, and it was not named at start.
        if (tenant === undefined) {
          for (const { job } of jobs.filter((j) => !theirs.some((s) => s.serves(j.job.tenant)))) {
            behind.add(job.tenant)
            what.push(job.id)
          }
        }
        if (behind.size > 0) {
          return yield* Effect.fail(new SchedulesNotSet({ tenants: behind, what: what.sort().join(", ") }))
        }
      }),
    scheduleStates: (jobIds, tenant) =>
      Effect.flatMap(clientOf(tenant), (client) =>
        Effect.forEach(jobIds, (id) =>
          Effect.tryPromise({
            try: () =>
              client.connection.withDeadline(
                Date.now() + SCHEDULE_TIMEOUT_MS,
                () => client.schedule.getHandle(`${prefix}${id}`).describe()
              ),
            catch: (cause) => cause instanceof ScheduleNotFoundError ? new NoSchedule() : new Unavailable({ cause })
          }).pipe(
            Effect.map((d): [string, ScheduleState][] => [[id, {
              paused: d.state.paused,
              nextRuns: d.info.nextActionTimes.slice(0, 3).map((t) => t.toISOString()),
              lastRunAt: d.info.recentActions.at(-1)?.takenAt.toISOString()
            }]]),
            Effect.catchTag("NoSchedule", () => Effect.succeed([])) // no schedule: no state
          ), { concurrency: SCHEDULE_CONCURRENCY })).pipe(Effect.map((pairs) => Object.fromEntries(pairs.flat()))),
    setSchedulePaused: (jobId, tenant, paused, note) =>
      Effect.flatMap(clientOf(tenant), (client) =>
        // The deadline alone: giving up on the call here would answer while it may still be made.
        attempt(() =>
          client.connection.withDeadline(Date.now() + SCHEDULE_TIMEOUT_MS, async () => {
            const h = client.schedule.getHandle(`${prefix}${jobId}`)
            // Temporal (1.33.0) confirms a pause or resume that comes within milliseconds after an update of the same
            // schedule, and drops it for good (328 of 336 tries): so it is asked what it has, and told again (417 of 417
            // then held).
            for (let tries = 0; tries < PAUSE_TRIES; tries++) {
              await (paused ? h.pause(note) : h.unpause(note))
              if ((await h.describe()).state.paused === paused) return
            }
            throw new Error(`Temporal confirms that the schedule of job ${jobId} is changed, and it is not`)
          })
        ))
  }
}

const settingsOf = (access: TemporalAccess) =>
  Effect.mapError(connectionTo(access), (cause) => new Unavailable({ cause }))

/** gRPC's PERMISSION_DENIED and UNAUTHENTICATED: the two ways of turning a caller away. */
const TURNED_AWAY: ReadonlySet<unknown> = new Set([7, 16])
const NOT_FOUND = 5
const STRANGER_TIMEOUT_MS = 10_000

/**
 * Fails unless the server turns away a caller with no credential. Our settings alone prove nothing: a server that does
 * not check takes our credential and everyone else's call too. An answer that is neither (it cannot be reached) is not
 * taken for a refusal.
 */
export const requireGuarded = (access: TemporalAccess, namespace: string): Effect.Effect<void, Unavailable> =>
  Effect.scoped(Effect.gen(function*() {
    const { apiKey: _, ...stranger } = yield* settingsOf(access)
    const connection = yield* Effect.acquireRelease(
      Effect.sync(() => Connection.lazy(stranger)),
      (c) => Effect.promise(() => c.close().catch(() => {}))
    )
    const open = new Unavailable({
      cause: `Temporal at ${access.address} answers a caller with no credential: turn its authorizer on`
    })
    yield* Effect.tryPromise({
      try: () =>
        connection.withDeadline(
          Date.now() + STRANGER_TIMEOUT_MS,
          () => connection.workflowService.describeNamespace({ namespace })
        ),
      catch: (cause) => cause as { code?: unknown }
    }).pipe(
      Effect.matchEffect({
        onSuccess: () => Effect.fail(open),
        onFailure: (e) =>
          TURNED_AWAY.has(e.code)
            ? Effect.void
            // It looked for the namespace on a stranger's behalf.
            : Effect.fail(e.code === NOT_FOUND ? open : new Unavailable({ cause: e }))
      })
    )
  }))

/**
 * Scoped Temporal adapter: the connection is closed when the scope ends (graceful shutdown), and its credential is kept
 * current while it lives. `tenants`: those with a namespace, where each has its own (`TEMPORAL_NAMESPACE`).
 */
export const temporalControllerScoped = (
  access: TemporalAccess,
  tenants: readonly TenantId[],
  queueBase = process.env.TASK_QUEUE ?? "agent-runs",
  scope = process.env.SCHEDULE_SCOPE,
  namespace = process.env.TEMPORAL_NAMESPACE ?? "default"
): Effect.Effect<RunController, Unavailable, Scope.Scope> =>
  Effect.gen(function*() {
    const made = yield* settingsOf(access)
    const connection = yield* Effect.acquireRelease(
      call(() => Connection.connect(made)),
      (c) => Effect.promise(() => c.close().catch(() => {})) // a finalizer never fails
    )
    yield* Effect.sleep(access.check).pipe(
      Effect.andThen(renewal(access, made, (credential) => connection.setApiKey(credential))),
      Effect.forever,
      Effect.forkScoped
    )
    return yield* Effect.try({
      try: () => overSpaces(connection, spacesOf(connection, namespace, tenants), queueBase, schedulePrefix(scope)),
      catch: (cause) => new Unavailable({ cause })
    })
  })

/** Temporal adapter, unscoped and without a credential (tests): run id == workflow id; signals match the refund workflow ("approval", "kill"). */
export async function createTemporalController(
  address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233",
  queueBase = process.env.TASK_QUEUE ?? "agent-runs",
  scope = process.env.SCHEDULE_SCOPE,
  namespace = process.env.TEMPORAL_NAMESPACE ?? "default",
  tenants: readonly TenantId[] = []
): Promise<RunController> {
  const prefix = schedulePrefix(scope)
  const connection = await Connection.connect({ address, tls: false })
  return overSpaces(connection, spacesOf(connection, namespace, tenants), queueBase, prefix)
}

export class RecordingController implements RunController {
  ping: RunController["ping"] = () => Effect.void
  approvals: Array<{ runId: RunId; approvalId: ApprovalId; approved: boolean; approver: string }> = []
  kills: RunId[] = []
  /** Runs told that their turn has come. */
  turns: RunId[] = []
  deliverTurn: RunController["deliverTurn"] = (runId) => Effect.sync(() => void this.turns.push(runId))
  /** Runs whose workflow is over. */
  closed = new Set<RunId>()
  isOpen: RunController["isOpen"] = (runId) => Effect.sync(() => !this.closed.has(runId))
  isRunOf: RunController["isRunOf"] = (runId, tenant) =>
    Effect.sync(() => this.started.some((s) => s.runId === runId && s.tenant === tenant))
  openRuns: RunController["openRuns"] = (tenant) =>
    Effect.sync(() => this.started.filter((s) => s.tenant === tenant && !this.closed.has(s.runId)).map((s) => s.runId))
  /** Tenants with something waiting for their worker. */
  waiting = new Set<TenantId>()
  hasWaitingWork: RunController["hasWaitingWork"] = (tenant) => Effect.sync(() => this.waiting.has(tenant))
  /** No worker is behind it, so none answers. */
  tryOperation: RunController["tryOperation"] = () => Effect.succeed({ ok: false, reason: "unanswered" })
  readCard: RunController["readCard"] = () => Effect.succeed({ ok: false, reason: "unanswered" })
  messages: Array<{ runId: RunId; step: number; text: string; by: string }> = []
  started: Array<
    {
      runId: RunId
      agentId: string
      tenant: TenantId
      requester: string
      input: Record<string, string | number | boolean>
      jobId?: JobId
      release?: RunRelease
      trial?: { agent?: string }
      replay?: { test: string; recording: Recording }
    }
  > = []
  synced: ScheduledJob[][] = []
  paused = new Map<JobId, boolean>()
  states: Record<string, ScheduleState> = {}
  start: RunController["start"] = (runId, input) => Effect.sync(() => {
    if (this.started.some((s) => s.runId === runId)) return { started: false } // same id, same as Temporal's REJECT_DUPLICATE
    this.started.push({ runId, ...input })
    return { started: true }
  })
  syncSchedules: RunController["syncSchedules"] = (jobs) =>
    Effect.sync(() => {
      this.synced.push([...jobs])
    })
  scheduleStates: RunController["scheduleStates"] = (ids) => Effect.sync(() => Object.fromEntries(ids.flatMap((id) => {
    const base = this.states[id]
    return base || this.paused.has(id)
      ? [[id, { nextRuns: [], ...base, paused: this.paused.get(id) ?? base?.paused ?? false }]]
      : []
  })))
  setSchedulePaused: RunController["setSchedulePaused"] = (id, _tenant, paused) =>
    Effect.sync(() => {
      this.paused.set(id, paused)
    })
  deliverApproval: RunController["deliverApproval"] = (runId, d) =>
    Effect.sync(() => {
      this.approvals.push({ runId, ...d })
    })
  kill = (runId: RunId) =>
    Effect.sync(() => {
      this.kills.push(runId)
    })
  deliverMessage = (runId: RunId, _tenant: TenantId, m: { step: number; text: string; by: string }) =>
    Effect.sync(() => {
      this.messages.push({ runId, ...m })
    })
}
