import { type ConfigSource, SecretName, tenantFolder } from "@agent-platform/arc-config"
import { JobIdSchema, TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { createHash } from "node:crypto"
import { cronProblem } from "./cron"
import { Unavailable } from "./errors"
import { ConcurrentRunsSchema } from "./turns"
import { roleNames } from "./types"

// A job is a run definition kept in git (like specs): which agent, with what fixed input, and how it may be started.
// Triggers: `manual` (a human starts it from the console or API) and/or `schedule` (recurring, backed by a Temporal Schedule).
// Every fired run is an ordinary run: same Cedar checks, same human approvals, spec hash recorded. A schedule never approves anything.

const Name = JobIdSchema.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u))
/** Whether this can be a job's id, for one that arrives in an address. */
export const isJobId = Schema.is(Name)
const Every = Schema.String.check(Schema.isPattern(/^[1-9][0-9]*(s|m|h|d)$/u))
// Five fields (minute hour day-of-month month day-of-week), checked here (cron.ts) as well as by Temporal later: a line
// Temporal refused would only show when the schedule is made, long after it was saved.
const Cron = Schema.String.check(Schema.makeFilter((line) => cronProblem(line)))

export const ScheduleSchema = Schema.Struct({
  cron: Schema.optional(Cron),
  every: Schema.optional(Every),
  /** IANA name, for example Europe/Rome. Required with `cron` so a schedule never silently runs in UTC. */
  timezone: Schema.optional(Schema.NonEmptyString),
  /** What to do when the previous run is still going. `skip` is the safe default: no pile-up of approvals. */
  overlap: Schema.Literals(["skip", "buffer_one", "allow_all"]),
  /** Initial state when the schedule is first created. Pausing later is a runtime action, not a git change. */
  startPaused: Schema.optional(Schema.Boolean)
}).check(
  Schema.makeFilter((s) =>
    (s.cron === undefined) !== (s.every === undefined) ? undefined : "give exactly one of cron or every"
  ),
  Schema.makeFilter((s) => s.cron !== undefined && s.timezone === undefined ? "cron needs a timezone" : undefined),
  Schema.makeFilter((s) => s.timezone === undefined || validTimezone(s.timezone) ? undefined : "unknown timezone")
)

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz })
    return true
  } catch {
    return false
  }
}

const PositiveInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))

/**
 * Push mode: an external system starts the run by calling the hook ingress (`POST /hooks/{jobId}`) with a CloudEvent.
 * Limits are required, not defaulted: an absent limit would be an unlimited hook.
 */
export const PushSchema = Schema.Struct({
  /**
   * How the sender signs and shapes its events. `cloudevents` (the default): a CloudEvent signed as in
   * docs/job-input-modes.md, input from its `data`. `stripe`: an event as Stripe sends it, checked against its
   * `Stripe-Signature`, input from `data.object`.
   */
  format: Schema.optional(Schema.Literals(["cloudevents", "stripe"])),
  /** Only events of this type are accepted (CloudEvents `type`, or Stripe's, as in checkout.session.completed). */
  eventType: Schema.NonEmptyString,
  /** Name of the signing secret in the secret store (never the value). */
  secret: SecretName,
  /** Fields taken from the event's `data` into the run input: name and type. Everything else in `data` is dropped. */
  input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
  maxStringLength: Schema.optional(PositiveInt),
  ratePerMinute: PositiveInt,
  /** Runs of this hook that may be running or waiting for approval at once; over it, the hook answers 429. */
  maxConcurrent: PositiveInt,
  maxBodyBytes: Schema.optional(PositiveInt)
})
export type JobPush = typeof PushSchema.Type

/**
 * Calls from other agents (A2A, docs/a2a-plan.md): the job is a skill they call on the hook port. Who may is part of
 * the job, so a manager admits it. Limits are required, as for a webhook.
 */
export const A2aSchema = Schema.Struct({
  /** Client ids, each with its token's secret in the tenant's `a2aClients` (scopes.json). */
  clients: Schema.Array(Schema.NonEmptyString).check(
    Schema.makeFilter((c) => c.length > 0 ? undefined : "name at least one client")
  ),
  /** Fields a call gives, taken from its data part: name and type. */
  input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
  maxStringLength: Schema.optional(PositiveInt),
  ratePerMinute: PositiveInt,
  maxConcurrent: PositiveInt
})
export type JobA2a = typeof A2aSchema.Type

/** The job's test: what the answer to its fixed input should hold. The platform keeps it; a client runs it. */
export const JobTestSchema = Schema.Struct({
  expect: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])).check(
    Schema.makeFilter((e) => Object.keys(e).length > 0 ? undefined : "a test expects at least one field")
  )
})

export const JobSchema = Schema.Struct({
  id: Name,
  tenant: TenantIdSchema,
  name: Schema.NonEmptyString,
  description: Schema.optional(Schema.String),
  agentId: Schema.NonEmptyString,
  /** Which of the tenant's teams owns it; keys bound to that team apply to its runs. */
  team: Schema.optional(Schema.NonEmptyString),
  /** Runs use only a database login bound to this job: a shared (tenant or team) one is not accepted. */
  ownDatabaseLogin: Schema.optional(Schema.Boolean),
  /** Fixed input for every run. Scalars only, like tool arguments. Dynamic work comes from connectors, not from here. */
  input: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean])),
  /** May a human start it on demand? Stated explicitly. */
  manual: Schema.Boolean,
  /** Runs of it that may be at work at once, however they start; the others wait their turn. Absent: only the tenant's limit. */
  concurrentRuns: Schema.optional(ConcurrentRunsSchema),
  schedule: Schema.optional(ScheduleSchema),
  push: Schema.optional(PushSchema),
  a2a: Schema.optional(A2aSchema),
  test: Schema.optional(JobTestSchema)
}).check(
  Schema.makeFilter((j) =>
    j.push && Object.keys(j.push.input).some((k) => Object.hasOwn(j.input, k))
      ? "push input fields must not collide with fixed input"
      : undefined
  ),
  Schema.makeFilter((j) =>
    j.a2a && Object.keys(j.a2a.input).some((k) => Object.hasOwn(j.input, k))
      ? "a2a input fields must not collide with fixed input"
      : undefined
  )
)
export type Job = typeof JobSchema.Type
export type JobSchedule = typeof ScheduleSchema.Type

/** Parses a duration like 15m into milliseconds. */
export const everyMs = (every: string): number => {
  const n = Number(every.slice(0, -1))
  return n * ({ s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const)[every.slice(-1) as "s" | "m" | "h" | "d"]
}

export const decodeJob = (raw: unknown) =>
  Schema.decodeUnknownEffect(JobSchema)(raw).pipe(Effect.mapError((cause) => new Unavailable({ cause })))

/**
 * Loads the `*.job.json` files of each tenant's folder, and those of `jobs`, if there is one. A bad file fails startup: a
 * job that silently did not load would look like a schedule that never fires. Ids must be unique across tenants.
 */
export const loadJobs = (
  source: ConfigSource,
  tenants: readonly string[] = []
): Effect.Effect<Job[], Unavailable> => Effect.gen(function*() {
  const unavailable = (cause: unknown) => new Unavailable({ cause })
  const jobs: Job[] = []
  const folders = [
    { folder: "jobs", owner: undefined },
    ...tenants.map((t) => ({ folder: tenantFolder(t, "jobs"), owner: t }))
  ]
  for (const { folder, owner } of folders) {
    const files = (yield* source.list(folder).pipe(Effect.mapError(unavailable))).filter((f) => f.endsWith(".job.json"))
    for (const f of files) {
      const name = `${folder}/${f}`
      const text = yield* source.read(name).pipe(Effect.mapError(unavailable))
      if (Option.isNone(text)) return yield* Effect.fail(unavailable(`${name}: listed but not there`))
      const raw = yield* Effect.try({
        try: () => JSON.parse(text.value) as unknown,
        catch: (cause) => unavailable(`${name}: ${String(cause)}`)
      })
      const job = yield* decodeJob(raw).pipe(Effect.mapError((e) => unavailable(`${name}: ${String(e.cause)}`)))
      if (owner !== undefined && job.tenant !== owner) {
        return yield* Effect.fail(unavailable(`${name}: its tenant is ${job.tenant}`))
      }
      jobs.push(job)
    }
  }
  const seen = new Set<string>()
  for (const j of jobs) {
    if (seen.has(j.id)) return yield* Effect.fail(new Unavailable({ cause: `duplicate job id ${j.id}` }))
    seen.add(j.id)
  }
  return jobs
})

// The keys are sorted as English sorts them, named here: left out, it is the machine's own locale, and two instances in
// different ones would give one job two hashes. (Kept as it began, or every hash saved would change.)
export const canonical = (v: unknown): string =>
  Array.isArray(v) ?
    `[${v.map(canonical).join(",")}]`
    : v && typeof v === "object" ?
    `{${
      Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined).sort(([a], [b]) =>
        a.localeCompare(b, "en-US")
      ).map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")
    }}`
    : JSON.stringify(v)

/** Identity of a definition: what a manager approves. Key order does not matter; any real change does. */
export const jobHash = (job: unknown): string => `sha256:${createHash("sha256").update(canonical(job)).digest("hex")}`

export const AdmitBodySchema = Schema.Struct({
  /** The release the manager looked at. Required: without it, what is admitted might not be what was read. */
  release: Schema.NonEmptyString,
  view: Schema.Array(Schema.Literals(roleNames)),
  edit: Schema.Array(Schema.Literals(roleNames)),
  run: Schema.Array(Schema.Literals(roleNames)),
  /** Write tools that skip human approval when the job runs on its schedule. Optional; absent means none. */
  waiveApproval: Schema.optional(Schema.Array(Schema.NonEmptyString))
})
