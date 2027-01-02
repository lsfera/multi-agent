import type { SecretStore } from "@agent-platform/arc-config"
import { type RunId, type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Clock, Effect, Schema } from "effect"
import { nowIso } from "../domain/clock"
import { Conflict, Unavailable } from "../domain/errors"
import { isAtWork, type TenantMove } from "../domain/moves"
import type { Run } from "../domain/types"
import type { Queryable } from "../store/migrations"
import type {
  ApprovalStore,
  AuditStore,
  ConfigStore,
  DefinitionStore,
  LockStore,
  MoveStore,
  RunStore
} from "../store/store"
import { type Digests, eraseTenant, importTenant, leaveTenant, NotMoved, tenantAt } from "../store/tenant-copy"
import { ControllerTag, JobsTag, PluginsTag, ScopesTag, store, StoreTag } from "./core"
import { grantsOf } from "./grants"
import { NEEDS_A_PERSON, reconcileSchedules, startReleaseTest, tenantJobContexts, tenantJobs } from "./jobs"
import { testResult } from "./release-test"
import { stopRun } from "./runs"
import { sourceInputs, sourcesOf, usablePeers, usableSkills } from "./sources"

// Moving a tenant to another installation, and back (docs/hosts.md, "Moving a tenant"). Each program works on the
// installation it runs in; what one side has to know of the other is handed over by the operator's command. Every step
// can be done again: one that was cut off, or found something in the way, is repeated once that is put right.

/** Who is on record for what the command does. */
const OPERATOR = "operator (moving the tenant)"

const refused = (reason: string) => Effect.fail(new NotMoved({ reason }))
const inDatabase = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (e) => e instanceof NotMoved ? e : new Unavailable({ cause: e }) })
const moveOf = (tenant: TenantId) => store((s: MoveStore) => s.getMove(tenant))

// ---- What each side has ----

const strings = Schema.Array(Schema.String)
const versions = Schema.Record(Schema.String, Schema.String)

/** What a tenant uses where it is, by name: no value of a secret, and nothing it wrote. */
export const SurveySchema = Schema.Struct({
  tenant: TenantIdSchema,
  database: Schema.Number,
  /** What scopes.json lets it use, list by list; of what has an address, with the address. */
  allowed: Schema.Record(Schema.String, strings),
  /** Keys that every tenant uses there: the slot and the name of the secret. */
  organization: versions,
  /** The secrets it may use that have a value there. */
  secrets: strings,
  jobs: Schema.Array(Schema.Struct({ id: Schema.String, admitted: Schema.Boolean })),
  /** Its agents from git, and what it reads that is reviewed in git, each with its version. */
  agents: versions,
  sources: versions,
  /** The catalog servers granted to it, with the entry that was reviewed. */
  servers: versions,
  open: strings
})
export type Survey = typeof SurveySchema.Type

/** Every secret a tenant may have a use for. */
const secretNames = (allowed: Survey["allowed"], hooks: readonly string[]) => {
  const named = (list: string) => (allowed[list] ?? []).map((entry) => entry.split(" -> ").at(-1)!)
  return [...new Set([...named("secrets"), ...named("hookSecrets"), ...named("a2aClients"), ...hooks])].sort()
}

/** The names a tenant's entry in scopes.json holds, so that two of them can be compared. */
const allowedTo = Effect.fnUntraced(function*(tenant: TenantId) {
  const entry = (yield* ScopesTag).tenants[tenant]
  const {
    a2aClients = {},
    apiKeys = {},
    databases = [],
    hookSecrets = [],
    peers = [],
    secrets = [],
    skills = [],
    teams = []
  } = entry ?? {}
  return {
    teams,
    secrets,
    databases,
    peers,
    skills,
    hookSecrets,
    apiKeys: Object.entries(apiKeys).flatMap(([name, hosts]) => hosts.map((host) => `${name} -> ${host}`)),
    a2aClients: Object.entries(a2aClients).map(([client, secret]) => `${client} -> ${secret}`)
  }
})

/** What it reads that comes with the content of an installation and not with its data. */
const reviewedSources = Effect.fnUntraced(function*(tenant: TenantId) {
  const inputs = yield* sourceInputs(tenant)
  const written = new Set(
    usableSkills(tenant, inputs.scopes, inputs.skills, inputs.madeSkills)
      .filter((s) => s.origin === "console").map((s) => s.skill.id)
  )
  const added = new Set(
    usablePeers(tenant, inputs.scopes, inputs.peers, inputs.madePeers)
      .filter((p) => p.origin === "console").map((p) => p.peer.id)
  )
  return Object.fromEntries(
    sourcesOf(tenant, inputs)
      .filter((s) =>
        s.kind === "database" || (s.kind === "peer" && !added.has(s.peer ?? "")) ||
        (s.kind === "skill" && !written.has(s.skill ?? ""))
      )
      .map((s) => [s.id, s.version.hash])
  )
})
const agentsOfGit = (tenant: TenantId) =>
  Effect.map(
    store((s: DefinitionStore) => s.listAgents(tenant)),
    (agents) => Object.fromEntries(agents.filter((a) => a.source !== "console").map((a) => [a.id, a.specHash ?? ""]))
  )

const withValue = (secrets: SecretStore, names: readonly string[]) =>
  Effect.filter(names, (name) =>
    secrets.get(name).pipe(
      Effect.map((values) => values.length > 0),
      Effect.mapError((cause) => new Unavailable({ cause }))
    ))

/** At the place it leaves: what the other installation needs to have for it. */
export const surveyTenant = Effect.fn("move.survey")(function*(db: Queryable, secrets: SecretStore, tenant: TenantId) {
  const move = yield* moveOf(tenant)
  const { database, used } = yield* inDatabase(() => tenantAt(db, tenant))
  if (used.length === 0) return yield* refused(`${tenant} has nothing here`)
  if (move?.state === "arriving") return yield* refused(`${tenant} has only arrived here, and does not work yet`)
  const allowed = yield* allowedTo(tenant)
  const jobs = yield* tenantJobContexts({ tenant })
  const grants = (yield* grantsOf(tenant)).filter((g) => g.desired === "installed")
  return {
    tenant,
    database,
    allowed,
    organization: Object.fromEntries(
      Object.entries((yield* ScopesTag).organization).map(([slot, { secret }]) => [slot, secret])
    ),
    secrets: yield* withValue(secrets, secretNames(allowed, jobs.flatMap((c) => c.job.push?.secret ?? []))),
    jobs: jobs.map((c) => ({ id: c.job.id, admitted: c.status === "admitted" })),
    agents: yield* agentsOfGit(tenant),
    sources: yield* reviewedSources(tenant),
    servers: Object.fromEntries(grants.map((g) => [g.serverId, g.entryHash])),
    open: (yield* underWay(tenant)).runs
  } satisfies Survey
})

export interface MovePlan {
  /** Why it cannot be moved now. */
  readonly stops: readonly string[]
  /** What it uses and would not find: it can be moved, and something of it would not work. */
  readonly missing: readonly string[]
  /** What somebody will have to do, or should know. */
  readonly notes: readonly string[]
}

const LISTS: Readonly<Record<string, string>> = {
  teams: "team",
  secrets: "secret",
  databases: "database",
  peers: "peer",
  skills: "skill",
  hookSecrets: "webhook secret",
  apiKeys: "API key and host",
  a2aClients: "calling agent and its secret"
}
const VERSIONED = { missing: "is not here", other: "is another version here" }
const compared = (what: string, theirs: Readonly<Record<string, string>>, here: Readonly<Record<string, string>>) =>
  Object.entries(theirs).flatMap(([id, version]) =>
    here[id] === version ? [] : [`${what} ${id} ${here[id] === undefined ? VERSIONED.missing : VERSIONED.other}`]
  )

/** At the place it goes to: what is in the way, and what is not there. Writes nothing. */
export const planMove = Effect.fn("move.plan")(
  function*(db: Queryable, secrets: SecretStore, survey: Survey) {
    const { tenant } = survey
    const stops: string[] = []
    const missing: string[] = []
    const notes: string[] = []
    const move = yield* moveOf(tenant)
    const arrived = move?.state === "arriving"
    const { database, used } = yield* inDatabase(() => tenantAt(db, tenant))
    if (database !== survey.database) {
      stops.push(
        `the database is at version ${database} here and at ${survey.database} there: bring both installations to one release`
      )
    }
    if (move?.state === "paused") stops.push(`${tenant} works here, and is paused`)
    else if (isAtWork(move) && used.length > 0) stops.push(`${tenant} works here already: it has ${used.join(", ")}`)

    const scopes = yield* ScopesTag
    if (scopes.tenants[tenant] === undefined) stops.push(`scopes.json does not name ${tenant}`)
    else {
      const controller = yield* ControllerTag
      const answers = yield* Effect.match(controller.openRuns(tenant), {
        onFailure: () => false,
        onSuccess: () => true
      })
      if (!answers) stops.push(`Temporal does not answer about ${tenant}: is its namespace made?`)
      const allowed: Survey["allowed"] = yield* allowedTo(tenant)
      for (const [list, names] of Object.entries(survey.allowed)) {
        const here = new Set(allowed[list])
        for (const name of names) if (!here.has(name)) missing.push(`scopes.json: ${LISTS[list] ?? list} ${name}`)
      }
    }
    for (const [slot, secret] of Object.entries(survey.organization)) {
      const here = scopes.organization[slot]?.secret
      if (here === undefined) missing.push(`scopes.json: organization, ${slot}`)
      else if (here !== secret) {
        notes.push(`${slot} is the secret ${here} here and ${secret} there: managers admit the jobs that use it again`)
      }
    }
    const here = new Set(yield* withValue(secrets, survey.secrets))
    for (const name of survey.secrets) if (!here.has(name)) missing.push(`the secret ${name} has no value`)

    // A job's id is one installation's, whoever has it.
    const taken = new Set([
      ...(yield* JobsTag).filter((j) => j.tenant !== tenant).map((j) => j.id),
      ...(yield* store((s: DefinitionStore) => s.listAllJobDefinitions())).filter((d) => d.tenant !== tenant)
        .map((d) => d.id)
    ])
    for (const { id } of survey.jobs) {
      if (taken.has(id as never)) stops.push(`the job id ${id} is another tenant's here`)
    }

    missing.push(...compared("agent", survey.agents, yield* agentsOfGit(tenant)))
    missing.push(...compared("", survey.sources, yield* reviewedSources(tenant)).map((s) => s.trim()))
    missing.push(...compared(
      "tool server",
      survey.servers,
      Object.fromEntries((yield* PluginsTag).list().map((p) => [p.id, p.hash]))
    ))

    if (arrived) {
      const now = new Map((yield* tenantJobContexts({ tenant })).map((c) => [c.job.id as string, c.status]))
      for (const { admitted, id } of survey.jobs) {
        if (admitted && now.get(id) !== "admitted") notes.push(`a manager has to admit the job ${id} again`)
      }
    }
    if (survey.open.length > 0) {
      notes.push(`${survey.open.length} runs were under way there: they end before it moves, or are stopped`)
    }
    return { stops, missing, notes } satisfies MovePlan
  }
)

// ---- At the place it leaves ----

/** What is still under way of a tenant: runs by the record or by Temporal, and decisions no run has heard of yet. */
const underWay = Effect.fnUntraced(function*(tenant: TenantId) {
  const controller = yield* ControllerTag
  const kept = yield* store((s: RunStore) => s.listUnendedRuns(tenant))
  const open = yield* controller.openRuns(tenant)
  const undelivered = yield* store((s: ApprovalStore) => s.listUndelivered())
  return {
    kept,
    runs: [...new Set([...kept.map((r) => r.id), ...open])].sort(),
    decisions: undelivered.filter((a) => a.tenant === tenant).length
  }
})

/**
 * Nothing new starts from now on: no schedule, no event, no person. Which schedules people had paused is kept, as they
 * are taken out of Temporal, and it goes with the tenant.
 */
export const pauseTenant = Effect.fn("move.pause")(function*(tenant: TenantId) {
  const move = yield* moveOf(tenant)
  if (move !== undefined && move.state !== "paused" && !isAtWork(move)) {
    return yield* refused(
      `${tenant} does not work here: it ${move.state === "moved" ? "has moved" : "has only arrived"}`
    )
  }
  if (move?.state !== "paused") {
    const controller = yield* ControllerTag
    // A person's pause waits for the same lock, so none is made between what is read here and what is kept. The time and
    // the jobs are read once it is our turn: the audit is then in order, and a job admitted during the wait is there.
    const locks: LockStore = yield* StoreTag
    const { kept, since } = yield* locks.withLock(
      "schedules",
      Effect.gen(function*() {
        const scheduled = (yield* tenantJobs(tenant)).filter((j) => j.schedule).map((j) => j.id)
        const since = yield* nowIso
        const states = yield* controller.scheduleStates(scheduled, tenant)
        const schedules = {
          ...move?.schedules,
          ...Object.fromEntries(Object.entries(states).map(([id, { paused }]) => [id, paused]))
        }
        const kept = yield* store((s: MoveStore) =>
          s.setMove(move?.state, { tenant, state: "paused", since, schedules })
        )
        return { kept, since }
      })
    )
    if (!kept) return yield* refused("somebody else is moving this tenant")
    yield* store((s: AuditStore) =>
      s.appendTenantAudit(tenant, { ts: since, step: "tenant.paused", outcome: `by ${OPERATOR}` })
    )
  }
  yield* reconcileSchedules(tenant)
})

export interface Patience {
  /** How long the runs under way may take to end by themselves. */
  readonly waitMs: number
  /** How long those that were stopped may take to end. */
  readonly stopMs?: number
  /** How long nothing may have been under way: a request that came in just before the pause may still start a run. */
  readonly quietMs?: number
  readonly everyMs?: number
}

/** Stops one run, as a person can. One that has just ended is as good. */
const stop = (id: RunId, tenant: TenantId, kept: Run | undefined) =>
  Effect.gen(function*() {
    if (kept) return yield* stopRun(kept, `requested by ${OPERATOR}`)
    // Temporal has it and no worker has reported it.
    yield* (yield* ControllerTag).kill(id, tenant)
  }).pipe(Effect.catchTag("Conflict", () => Effect.void))

/**
 * Waits until nothing of a paused tenant is under way. After `waitMs` the runs that are left are stopped, and named: they
 * are to be started again where the tenant goes to.
 */
export const drainTenant = Effect.fn("move.drain")(function*(
  tenant: TenantId,
  { everyMs = 2_000, quietMs = 15_000, stopMs = 180_000, waitMs }: Patience,
  say: (line: string) => Effect.Effect<void> = () => Effect.void
) {
  if ((yield* moveOf(tenant))?.state !== "paused") return yield* refused(`${tenant} is not paused here`)
  const began = yield* Clock.currentTimeMillis
  const stopped = new Set<RunId>()
  let quietSince: number | undefined
  let said: number | undefined
  while (true) {
    const { decisions, kept, runs } = yield* underWay(tenant)
    const now = yield* Clock.currentTimeMillis
    if (runs.length + decisions === 0) {
      quietSince ??= now
      if (now - quietSince >= quietMs) return [...stopped].sort()
    } else {
      quietSince = undefined
      if (runs.length !== said) yield* say(`${runs.length} runs under way`)
      said = runs.length
      if (now - began >= waitMs + stopMs) {
        return yield* refused(
          `these runs do not end, although they were stopped: ${
            runs.slice(0, 20).join(", ")
          }. Is a worker of ${tenant} at work?`
        )
      }
      if (now - began >= waitMs) {
        for (const id of runs) {
          if (stopped.has(id)) continue
          yield* stop(id, tenant, kept.find((r) => r.id === id))
          stopped.add(id)
        }
      }
    }
    yield* Effect.sleep(everyMs)
  }
})

/** The tenant works at `to` from now on: calls for it are passed on, and people are told. */
export const letTenantGo = Effect.fn("move.leave")(
  function*(db: Queryable, tenant: TenantId, to: string, imported: Digests) {
    const move = yield* moveOf(tenant)
    if (move?.state === "moved" && move.to === to && !move.erasedAt) return // the answer was lost, or it is done again
    const now = yield* nowIso
    yield* inDatabase(() => leaveTenant(db, tenant, now, to, imported))
  }
)

/**
 * Deletes what a tenant that has moved left here. Its tool servers are taken away first, by the installer, as nobody
 * would know of them afterwards; `anyway` is for an installation whose installer is gone.
 */
export const eraseLeftTenant = Effect.fn("move.erase")(function*(db: Queryable, tenant: TenantId, anyway: boolean) {
  const move = yield* moveOf(tenant)
  if (move?.state === "moved" && move.erasedAt) return undefined
  const running = [
    ...new Set(
      (yield* store((s: ConfigStore) => s.listToolHosts())).filter((h) => h.tenant === tenant)
        .flatMap((h) => Object.keys(h.servers))
    )
  ]
  if (move?.state === "moved" && running.length > 0 && !anyway) {
    return yield* refused(`the installer has not removed ${running.join(", ")} yet: is it at work?`)
  }
  const now = yield* nowIso
  return yield* inDatabase(() => eraseTenant(db, tenant, now))
})

// ---- At the place it goes to ----

export const takeTenant = Effect.fn("move.import")(
  function*(db: Queryable, tenant: TenantId, lines: AsyncIterable<string>) {
    const now = yield* nowIso
    return yield* inDatabase(() => importTenant(db, tenant, now, lines))
  }
)

/** What was tried of a tenant: a job, or that a tool server of its runs. */
export interface Tried {
  readonly what: string
  /** Absent: it passed. */
  readonly problem?: string
}

/**
 * Tries the tenant's jobs before it works here: the test of each job that has one and that a manager had admitted, as a
 * trial, with the keys, the tools and the data of this place. Waits until the tenant's tool servers are installed and its
 * worker serves the jobs.
 */
export const testTenant = Effect.fn("move.test")(function*(
  tenant: TenantId,
  { everyMs = 2_000, waitMs }: Pick<Patience, "everyMs" | "waitMs">
) {
  const began = yield* Clock.currentTimeMillis
  const late = Effect.map(Clock.currentTimeMillis, (now) => now - began >= waitMs)
  const servers = Effect.map(
    grantsOf(tenant),
    (all) => all.filter((g) => g.desired === "installed" && !g.hosted)
  )
  const isOnItsWay = (phase: string) => phase === "pending" || phase === "installing"
  while ((yield* servers).some((g) => isOnItsWay(g.phase)) && !(yield* late)) yield* Effect.sleep(everyMs)
  const installed = (yield* servers).map((g): Tried => ({
    what: `tool server ${g.serverId}`,
    ...(g.phase === "ready" ? {} : {
      problem: isOnItsWay(g.phase) ? "it is not installed: is the installer at work here?" : g.detail ?? "it failed"
    })
  }))

  const jobs = (yield* tenantJobContexts({ tenant })).filter((c) => c.job.test && c.admission)
  const tested = yield* Effect.forEach(jobs, ({ job }) =>
    Effect.gen(function*() {
      const start = Effect.gen(function*() {
        const now = (yield* tenantJobContexts({ tenant })).find((c) => c.job.id === job.id)
        if (now?.status !== "admitted") {
          return yield* Effect.fail(new Conflict({ reason: "it is not admitted here as it is now" }))
        }
        return yield* startReleaseTest(job, now.release, OPERATOR)
      })
      const begin: typeof start = Effect.catchTag(
        start,
        "Conflict",
        (e) =>
          Effect.flatMap(
            late,
            (over) =>
              over || e.reason === NEEDS_A_PERSON ? Effect.fail(e) : Effect.andThen(Effect.sleep(everyMs), begin)
          )
      )
      const { runId } = yield* begin
      while (true) {
        const run = yield* store((s: RunStore) => s.getRun(runId))
        const events = yield* store((s: RunStore) => s.listRunEvents(runId))
        const result = testResult(job.test?.expect ?? {}, run, events)
        // At a write it stops: so far everything it needed was there.
        if (result.result === "pass" || result.result === "would_write") return undefined
        if (result.result === "fail") return result.problems.join("; ")
        if (yield* late) return "it does not end"
        yield* Effect.sleep(everyMs)
      }
    }).pipe(
      Effect.catchTag("Conflict", (e) => Effect.succeed(e.reason)),
      Effect.map((problem): Tried => ({ what: `job ${job.id}`, ...(problem === undefined ? {} : { problem }) }))
    ), { concurrency: 4 })
  return [...installed, ...tested]
})

/**
 * The tenant works here from now on, with its schedules as they were: after it arrived, or when a pause ends without a
 * move. `lost` is for one that moved away to an installation that is no more: what it did there since is not here.
 */
export const openTenant = Effect.fn("move.open")(function*(tenant: TenantId, lost: boolean) {
  const move = yield* moveOf(tenant)
  if (move === undefined) return
  if (move.state === "moved") {
    if (move.erasedAt) return yield* refused(`${tenant} has moved, and its data was erased here`)
    if (!lost) return yield* refused(`${tenant} works${move.to ? ` at ${move.to}` : " elsewhere"} now`)
  }
  if (move.state !== "opening") {
    const since = yield* nowIso
    const { schedules } = move
    const opening: TenantMove = { tenant, state: "opening", since, ...(schedules ? { schedules } : {}) }
    if (!(yield* store((s: MoveStore) => s.setMove(move.state, opening)))) {
      return yield* refused("somebody else is moving this tenant")
    }
    const what = move.state === "arriving" ? "tenant.arrived" : "tenant.resumed"
    yield* store((s: AuditStore) => s.appendTenantAudit(tenant, { ts: since, step: what, outcome: `by ${OPERATOR}` }))
  }
  yield* reconcileSchedules(tenant)
  yield* store((s: MoveStore) => s.endMove(tenant, "opening"))
})
