import { peerHost } from "@agent-platform/arc-a2a/peers"
import { type Skill, specHash } from "@agent-platform/arc-llm"
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { JobId, TenantId } from "@agent-platform/contracts"
import { Cause, Deferred, type Duration, Effect, Option, Ref, Schema } from "effect"
import { createHash, randomUUID } from "node:crypto"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import type { ScheduledJob } from "../domain/controller"
import { BadRequest, Conflict, NotFound, SchedulesNotSet, Unavailable } from "../domain/errors"
import { AdmitBodySchema, canonical, type Job, jobHash } from "../domain/jobs"
import { isAtWork } from "../domain/moves"
import { manualRunId, testRunId } from "../domain/run-ids"
import { isDbSlot, isLlmSlot, resolve, type Scopes } from "../domain/scopes"
import type { AdmissionStatus, Agent, Binding, JobAdmission, JobGrants, JobView, User } from "../domain/types"
import {
  agentVersion,
  jobVersion,
  type Release,
  type ReleaseVersion,
  releaseVersion,
  typedVersion,
  type Version
} from "../domain/versions"
import type {
  AuditStore,
  ConfigStore,
  DefinitionStore,
  LockStore,
  MoveStore,
  RunStore,
  VersionStore
} from "../store/store"
import { partOfPack } from "./checks"
import {
  allowed,
  ControllerTag,
  filterAllowed,
  JobsTag,
  keepStarted,
  keepVersion,
  MAX_MESSAGE,
  parse,
  PauseWaitLimit,
  PeersTag,
  require_,
  requireAtWork,
  SchedulesTag,
  ScopesTag,
  store,
  StoreTag
} from "./core"
import { testResult } from "./release-test"
import { sourcesRead, tenantSkills, tenantSources, type ToolSource, usablePeers } from "./sources"
import { keptTestsFor } from "./tests"
import { requireRoom } from "./turns"

// ---- Jobs (catalog): definitions in git, admitted by a manager with role assignments, then started by a human or a schedule ----

const NO_GRANTS: JobGrants = { view: [], edit: [], run: [] }

/** The sources an agent reads: those its tools come from (integrations, data sources, catalog servers) and its skills. */
const readBy = (agent: Agent | undefined, sources: readonly ToolSource[]) => {
  const skills = new Set(agent?.skills ?? [])
  const peers = new Set(agent?.peers ?? [])
  return [
    ...sourcesRead((agent?.tools ?? []).map((t) => t.name), sources),
    ...sources.filter((s) =>
      (s.skill !== undefined && skills.has(s.skill)) || (s.peer !== undefined && peers.has(s.peer))
    )
  ]
}

const versionsBy = (versions: readonly Version[]) => Object.fromEntries(versions.map((v) => [v.name, v.hash]))

/** The members of an agent's team as workers registered them; undefined where none has. */
const teamOf = (agent: Agent | undefined, agents: readonly Agent[]) =>
  (agent?.team ?? []).map((id) => ({ id, member: agents.find((a) => a.id === id) }))

/** The agent and its team: everyone whose tools a run of it may reach. */
const everyone = (agent: Agent | undefined, agents: readonly Agent[]) => [
  agent,
  ...teamOf(agent, agents).map((t) => t.member)
]

/** The sources of everyone, each once. */
const readByAll = (agent: Agent | undefined, agents: readonly Agent[], sources: readonly ToolSource[]) => [
  ...new Set(everyone(agent, agents).flatMap((a) => readBy(a, sources)))
]

const versionsOf = (agent: Agent | undefined, sources: readonly ToolSource[]) => {
  const read = readBy(agent, sources).map((s) => s.version)
  return {
    ...(agent?.specHash ? { agent: agent.specHash } : {}),
    ...(read.length > 0 ? { integrations: versionsBy(read) } : {})
  }
}

/**
 * The release in force for a job: the exact versions of the job, of its agent and of every source its tools come from:
 * a saved API integration (where it calls, with which key, every operation as described), a data source (its queries)
 * or a catalog server (its reviewed entry, manifest and configuration). For a lead, the same of each member.
 */
export const releaseOf = (
  job: Job,
  agent: Agent | undefined,
  sources: readonly ToolSource[],
  agents: readonly Agent[]
): ReleaseVersion => {
  const team = teamOf(agent, agents)
  return releaseVersion(job.id, {
    job: jobHash(job),
    ...versionsOf(agent, sources),
    ...(team.length > 0
      ? { team: Object.fromEntries(team.map((t) => [t.id, versionsOf(t.member, sources)])) }
      : {})
  })
}

/** What a run is given of its release: what it compares with what the worker serves. */
export const runRelease = (release: ReleaseVersion) => {
  const { job: _, ...served } = release.content
  return { id: release.hash, ...served }
}

/**
 * Is the manager's admission still about what is deployed now? Another release in force (the definition, the agent's
 * spec or an API it reads changed) makes it stale, and so do other keys.
 */
export const admissionStatus = (
  job: Job,
  admission: JobAdmission | undefined,
  agent: Agent | undefined,
  sources: readonly ToolSource[],
  agents: readonly Agent[],
  currentBindings?: string
): AdmissionStatus => {
  if (!admission) return "not_admitted"
  if (admission.release !== releaseOf(job, agent, sources, agents).hash) return "stale"
  if (admission.bindingsHash && currentBindings && admission.bindingsHash !== currentBindings) return "stale"
  return "admitted"
}

/**
 * What a manager approves about keys: for every model key and database slot, and the key of each hosted server its agent
 * reads, the name in force for this job and where it is set.
 */
export const jobBindingsHash = (
  scopes: Scopes,
  bindings: readonly Binding[],
  job: Job,
  agent: Agent | undefined,
  sources: readonly ToolSource[],
  agents: readonly Agent[]
): string => {
  const keys = new Set(readByAll(agent, agents, sources).flatMap((s) => s.keySlots))
  const slots = [...new Set([...Object.keys(scopes.organization), ...bindings.map((b) => b.slot)])]
    .filter((slot) => isLlmSlot(slot) || isDbSlot(slot) || keys.has(slot)).sort()
  const target = { tenant: job.tenant, team: job.team, jobId: job.id }
  const inForce = slots.flatMap((slot) => {
    const e = resolve(scopes, bindings, target, slot).effective
    return e ? [[slot, e.level, e.secret]] : []
  })
  return `sha256:${createHash("sha256").update(canonical(inForce)).digest("hex")}`
}

/**
 * Does a worker serve the release as it is now: a console agent as it was written, the APIs as they are saved? Also
 * what that release is made of, for keeping its versions.
 */
const workerServes = (
  tenant: TenantId,
  job: Job,
  agent: Agent | undefined,
  sources: readonly ToolSource[],
  agents: readonly Agent[]
) =>
  Effect.map(store((s: DefinitionStore) => s.listAgentDefinitions(tenant)), (all) => {
    const team = teamOf(agent, agents)
    const served = [{ id: job.agentId, member: agent }, ...team]
    const made = served.flatMap(({ id }) => all.find((d) => d.id === id) ?? [])
    const serves = served.every(({ id, member }) => {
      const written = all.find((d) => d.id === id)
      return !(written && member?.specHash !== specHash(written.spec)) &&
        canonicalHash(member?.integrations ?? {}) ===
          canonicalHash(versionsBy(readBy(member, sources).map((s) => s.version)))
    }) && served.every(({ member }) => member !== undefined)
    const read = readByAll(agent, agents, sources).map((s) => s.version)
    return { serves, made, read }
  })

const notServed = new Conflict({
  reason: "the worker has not picked up the agent and its APIs as they are now: try again shortly"
})

/** The latest test of a release, and how it went, read from its run. */
const latestTest = (job: Job, release: string) =>
  Effect.gen(function*() {
    if (!job.test) return undefined
    const found = (yield* store((s: DefinitionStore) => s.listReleaseTests(job.tenant, job.id))).find((t) =>
      t.release === release
    )
    if (!found) return undefined
    const { run, events } = yield* Effect.all(
      {
        run: store((s: RunStore) => s.getRun(found.runId)),
        events: store((s: RunStore) => s.listRunEvents(found.runId))
      },
      { concurrency: "unbounded" }
    )
    return { runId: found.runId, by: found.by, at: found.at, ...testResult(job.test.expect, run, events) }
  })

/** The skills a release names, its team's too: `skill:<id>` to the version. */
const skillsOf = (release: Release) =>
  new Map(
    [release, ...Object.values(release.team ?? {})]
      .flatMap((r) => Object.entries(r.integrations ?? {}))
      .filter(([name]) => name.startsWith("skill:"))
  )

/**
 * The skills of the release in force, each beside what was admitted: a skill's text is followed as instructions, so a
 * manager reads it, and what changed in it, before admitting.
 */
const skillsToReview = (
  tenant: TenantId,
  release: ReleaseVersion,
  admission: JobAdmission | undefined,
  usable: ReadonlyMap<string, Skill>
) =>
  Effect.gen(function*() {
    const now = skillsOf(release.content)
    const stored = <K extends "release" | "skill">(kind: K, hash: string) =>
      Effect.flatMap(
        store((s: VersionStore) => s.getVersion(tenant, kind, hash)),
        (v) => v ? Effect.map(typedVersion(v), (t) => t as Extract<Version, { kind: K }>) : Effect.succeed(undefined)
      )
    const admitted = admission?.release ? yield* stored("release", admission.release) : undefined
    const before = admitted ? skillsOf(admitted.content) : undefined
    const names = [...new Set([...now.keys(), ...(before?.keys() ?? [])])].sort()
    return yield* Effect.forEach(names, (name) =>
      Effect.gen(function*() {
        const id = name.slice("skill:".length)
        const version = now.get(name)
        const was = before?.get(name)
        const skill = version === undefined ? undefined : usable.get(id)
        const previous = was === undefined || was === version ? undefined : (yield* stored("skill", was))?.content
        return {
          id,
          state: version === undefined
            ? "removed" as const
            : before === undefined || was === version
            ? "read" as const
            : was === undefined
            ? "added" as const
            : "changed" as const,
          ...(skill ? { description: skill.description, text: skill.text } : {}),
          ...(previous ? { previous: { description: previous.description, text: previous.text } } : {})
        }
      }))
  })

/** Everything Cedar and the console need to know about one job. */
const jobContext = (
  job: Job,
  admissions: readonly JobAdmission[],
  agents: readonly Agent[],
  sources: readonly ToolSource[],
  currentBindings: string
) => {
  const admission = admissions.find((a) => a.jobId === job.id && a.tenant === job.tenant)
  const agent = agents.find((a) => a.id === job.agentId)
  const status = admissionStatus(job, admission, agent, sources, agents, currentBindings)
  const grants = status === "admitted" && admission ? admission.grants : NO_GRANTS
  const ref: ResourceRef = {
    type: "Job",
    id: job.id,
    tenant: job.tenant,
    job: { admitted: status === "admitted", ...grants }
  }
  return { admission, status, grants, ref, release: releaseOf(job, agent, sources, agents) }
}

/** A tenant's jobs: those in git and those made in the console. A job in git wins its id. */
export const tenantJobs = Effect.fn("api.tenantJobs")(function*(tenant: TenantId) {
  const git = yield* JobsTag
  const made = (yield* store((s: DefinitionStore) => s.listJobDefinitions(tenant))).map((d) => d.job)
  return [...git.filter((j) => j.tenant === tenant), ...made.filter((j) => !git.some((g) => g.id === j.id))]
})

/** Every job of the tenant, with whether its admission still holds. */
export const tenantJobContexts = (user: Pick<User, "tenant">) => Effect.gen(function*() {
  const mine = yield* tenantJobs(user.tenant)
  const admissions = yield* store((s: DefinitionStore) => s.listAdmissions(user.tenant))
  const agents = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const sources = yield* tenantSources(user.tenant)
  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const scopes = yield* ScopesTag
  return mine.map((job) => ({
    job,
    ...jobContext(
      job,
      admissions,
      agents,
      sources,
      jobBindingsHash(scopes, bindings, job, agents.find((a) => a.id === job.agentId), sources, agents)
    )
  }))
})

const ownJob = (user: User, id: JobId) => Effect.gen(function*() {
  const found = (yield* tenantJobContexts(user)).find((c) => c.job.id === id) // another tenant's job looks like one that does not exist
  return found ?? (yield* Effect.fail(new NotFound()))
})

export const listJobs = Effect.fn("api.listJobs")(function*(user: User) {
  const visible = yield* filterAllowed(yield* tenantJobContexts(user), (c) => allowed(user, "jobs/read", c.ref))
  const controller = yield* ControllerTag
  const states = yield* controller.scheduleStates(
    visible.filter((c) => c.job.schedule && c.status === "admitted").map((c) => c.job.id),
    user.tenant
  )
  const agents = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))
  const git = yield* JobsTag
  const usable = new Map((yield* tenantSkills(user.tenant)).map((s) => [s.skill.id, s.skill]))
  const reachable = usablePeers(user.tenant, yield* ScopesTag, yield* PeersTag)
  // What the agent is, as far as the API knows: the console's words when it wrote them, else what a worker registered.
  const specOf = (id: string) => made.find((d) => d.id === id)?.spec
  const agentOf = (id: string): JobView["agent"] => {
    const spec = specOf(id)
    const known = agents.find((a) => a.id === id)
    // A member too: what it is told is admitted with the lead, so whoever admits reads it.
    const team = (spec?.team ?? known?.team ?? []).map((id) => {
      const member = specOf(id)
      return member
        ? { id, tools: [...member.tools], instructions: member.instructions }
        : { id, tools: (agents.find((a) => a.id === id)?.tools ?? []).map((t) => t.name) }
    })
    const asks = (spec?.peers ?? known?.peers ?? []).map((id) => {
      const peer = reachable.find((p) => p.id === id)
      // One the tenant no longer has is still named: the manager is told of everything the agent says it asks.
      return peer
        ? { id, description: peer.description, host: peerHost(peer.card), classification: peer.classification }
        : { id }
    })
    const lead = { ...(team.length > 0 ? { team } : {}), ...(asks.length > 0 ? { peers: asks } : {}) }
    if (spec) return { name: spec.name, tools: [...spec.tools], instructions: spec.instructions, ...lead }
    return known && { name: known.name, tools: known.tools.map((t) => t.name), ...lead }
  }
  const definitionRef = (id: string): ResourceRef => ({ type: "Definition", id, tenant: user.tenant })
  const ofPack = yield* partOfPack(user.tenant)
  return yield* Effect.forEach(visible, ({ job: j, status, admission, release, ref }) =>
    Effect.gen(function*() {
      const origin = git.some((g) => g.id === j.id) ? "git" as const : "console" as const
      const part = origin === "console" ? ofPack("job", j.id) : {}
      const releaseTest = yield* latestTest(j, release.hash)
      const keptTests = yield* keptTestsFor(user, j.agentId, release.content.agent)
      const skills = yield* skillsToReview(user.tenant, release, admission, usable)
      return {
        id: j.id,
        name: j.name,
        description: j.description,
        agentId: j.agentId,
        manual: j.manual,
        concurrentRuns: j.concurrentRuns,
        origin,
        ...part,
        ...(j.ownDatabaseLogin ? { ownDatabaseLogin: true } : {}),
        input: { ...j.input },
        agent: agentOf(j.agentId),
        ...(j.test ? { test: { expect: { ...j.test.expect } } } : {}),
        ...(releaseTest ? { releaseTest } : {}),
        canTest: j.test !== undefined && (yield* allowed(user, "jobs/test", ref)),
        canEdit: origin === "console" && !part.pack && (yield* allowed(user, "definitions/write", definitionRef(j.id))),
        ...(keptTests ? { keptTests } : {}),
        ...(skills.length > 0 ? { skills } : {}),
        release: release.hash,
        admission: {
          status,
          grants: admission?.grants,
          approvedBy: admission?.approvedBy,
          approvedAt: admission?.approvedAt,
          waivedTools: admission?.waivedTools,
          ...(admission
            ? {
              versions: {
                release: admission.release,
                job: admission.definitionHash,
                agent: admission.agentSpecHash,
                integrations: admission.integrationVersions
              }
            }
            : {})
        },
        chat: agents.find((a) => a.id === j.agentId)?.conversation === true,
        writeTools: (agents.find((a) => a.id === j.agentId)?.tools ?? [])
          .filter((t) => t.sideEffect === "write" && !t.atMostOnce)
          .map((t) => t.name),
        // A member's too: the admission is of the whole team.
        atMostOnceTools: everyone(agents.find((a) => a.id === j.agentId), agents)
          .flatMap((a) => a?.tools ?? [])
          .filter((t) => t.atMostOnce)
          .map((t) => t.name),
        a2a: j.a2a && {
          clients: [...j.a2a.clients],
          input: j.a2a.input,
          ratePerMinute: j.a2a.ratePerMinute,
          maxConcurrent: j.a2a.maxConcurrent,
          maxStringLength: j.a2a.maxStringLength
        },
        push: j.push && {
          format: j.push.format ?? "cloudevents",
          eventType: j.push.eventType,
          secret: j.push.secret,
          input: j.push.input,
          ratePerMinute: j.push.ratePerMinute,
          maxConcurrent: j.push.maxConcurrent,
          maxStringLength: j.push.maxStringLength,
          maxBodyBytes: j.push.maxBodyBytes
        },
        schedule: j.schedule &&
          {
            cron: j.schedule.cron,
            every: j.schedule.every,
            timezone: j.schedule.timezone,
            overlap: j.schedule.overlap,
            startPaused: j.schedule.startPaused,
            ...states[j.id]
          }
      } satisfies JobView
    }), { concurrency: "unbounded" })
})

/**
 * Jobs whose admission is current, across the tenants at work here: exactly the ones allowed to have a schedule. For a
 * tenant that has just come, with each schedule paused or not as it was where it came from.
 */
const activeJobs = Effect.gen(function*() {
  const git = yield* JobsTag
  const made = yield* store((s: DefinitionStore) => s.listAllJobDefinitions())
  const moves = new Map((yield* store((s: MoveStore) => s.listMoves())).map((m) => [m.tenant, m]))
  const out: ScheduledJob[] = []
  for (const tenant of new Set([...git.map((j) => j.tenant), ...made.map((d) => d.tenant)])) {
    const move = moves.get(tenant)
    if (!isAtWork(move)) continue
    const admissions = yield* store((s: DefinitionStore) => s.listAdmissions(tenant))
    const agents = yield* store((s: DefinitionStore) => s.listAgents(tenant))
    const sources = yield* tenantSources(tenant)
    const bindings = yield* store((s: ConfigStore) => s.listBindings(tenant))
    const scopes = yield* ScopesTag
    for (const j of yield* tenantJobs(tenant)) {
      const agent = agents.find((a) => a.id === j.agentId)
      const bound = jobBindingsHash(scopes, bindings, j, agent, sources, agents)
      const c = jobContext(j, admissions, agents, sources, bound)
      if (c.status === "admitted" && c.admission) {
        const paused = move?.schedules?.[j.id]
        out.push({
          job: j,
          approvalWaivers: c.admission.waivedTools,
          release: runRelease(c.release),
          ...(paused === undefined ? {} : { paused })
        })
      }
    }
  }
  return out
})

/** Makes Temporal's schedules match what is admitted: every tenant's, or those of one. */
const syncSchedules = (tenant?: TenantId) =>
  Effect.gen(function*() {
    const controller = yield* ControllerTag
    const { owed } = yield* SchedulesTag
    // One at a time across API instances: two making Temporal match what is admitted would race on create and delete.
    const locks: LockStore = yield* StoreTag
    // Who was owed when this look began, which one at every tenant clears.
    let cleared: ReadonlySet<TenantId> = new Set()
    yield* locks.withLock(
      "schedules",
      Effect.gen(function*() {
        cleared = yield* Ref.getAndUpdate(
          owed,
          (o) => new Set([...o].filter((t) => tenant !== undefined && t !== tenant))
        )
        yield* controller.syncSchedules(yield* activeJobs, tenant)
      })
    ).pipe(Effect.onError((cause) => {
      // Owed now: the tenants it could not do, else the one it was for (also when the lock itself could not be had),
      // else, of a look at every tenant that failed as a whole, those it cleared.
      const e = Option.getOrUndefined(Cause.findErrorOption(cause))
      const still = e instanceof SchedulesNotSet ? e.tenants : tenant === undefined ? cleared : [tenant]
      return Ref.update(owed, (o) => new Set([...o, ...still]))
    }))
  }).pipe(Effect.withSpan("api.reconcileSchedules"))

/** For one tenant. It fails when its schedules could not be made to match, and not for another's: those are owed. */
const matchSchedules = (tenant: TenantId) =>
  syncSchedules(tenant).pipe(
    Effect.catchTag(
      "SchedulesNotSet",
      (e) => e.tenants.has(tenant) ? Effect.fail(new Unavailable({ cause: e })) : Effect.logWarning(e.message)
    )
  )

/**
 * After anything of a tenant's that can change what is admitted. What it could not do is tried again, and what it did is
 * looked at once more (`retrySchedules`).
 */
export const reconcileSchedules = (tenant: TenantId) =>
  Effect.tap(
    matchSchedules(tenant),
    () =>
      Effect.flatMap(
        SchedulesTag,
        ({ changed }) =>
          Ref.update(changed, (c) => ({ ...c, now: c.now === "every" ? c.now : new Set(c.now).add(tenant) }))
      )
  )

/** The same, as the last step of a use case whose first argument is the person: `Effect.fn(name)(body, thenSchedules)`. */
export const thenSchedules = <A, E, R>(effect: Effect.Effect<A, E, R>, user: User) =>
  Effect.tap(effect, () => reconcileSchedules(user.tenant))

/** Every tenant's in one pass. The tenants it could not do are owed, which is no failure of the pass. */
const matchAllSchedules = syncSchedules().pipe(
  Effect.catchTag("SchedulesNotSet", (e) => Effect.logWarning(`${e.message}: tried again every minute`))
)

/**
 * At startup, for every tenant. It fails only when nothing could be checked: one tenant's trouble is not the others'.
 * What it did is looked at once more (`retrySchedules`): an API that stopped may have left a schedule just made.
 */
export const reconcileAllSchedules = Effect.tap(
  matchAllSchedules,
  () => Effect.flatMap(SchedulesTag, ({ changed }) => Ref.update(changed, (c) => ({ ...c, now: "every" as const })))
)

/**
 * Tries again for the tenants whose schedules are owed, and looks once more at what was made to match: the tenants that
 * changed, or every tenant after the check at start. Temporal's list, which says what is to be deleted, names a schedule
 * only some time after it was made (half a second on a busy server): one whose job was withdrawn that soon was not
 * found, and would go on starting runs. So the second look is in the second round after, never just after. One at every
 * tenant that fails as a whole is made again in the next round.
 */
export const retrySchedules = Effect.gen(function*() {
  const { changed, owed } = yield* SchedulesTag
  const { before: due } = yield* Ref.getAndUpdate(changed, (c) => ({ now: new Set<TenantId>(), before: c.now }))
  const again = yield* Ref.get(owed)
  // A look at every tenant does those that changed too.
  yield* Effect.forEach(
    new Set([...again, ...(due === "every" ? [] : due)]),
    (tenant) =>
      Effect.catch(
        again.has(tenant) ? reconcileSchedules(tenant) : matchSchedules(tenant),
        (e) => Effect.logWarning(`the schedules of ${tenant} still do not match its jobs`, e)
      ),
    { discard: true }
  )
  if (due !== "every") return
  yield* Effect.catch(matchAllSchedules, (e) =>
    Effect.andThen(
      Ref.update(changed, (c) => ({ ...c, before: "every" as const })),
      Effect.logWarning("the schedules could not be looked at again", e)
    ))
})

const RunBody = Schema.Struct({
  /** The first thing the person says, for a job whose agent holds a conversation. */
  message: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(MAX_MESSAGE)))
})

/**
 * Manual trigger. Authorized by the manager's run grant, not by a per-run approval. The human becomes the requester,
 * so separation of duties still keeps them from approving their own writes inside the run.
 */
export const runJob = Effect.fn("api.runJob")(function*(user: User, id: JobId, body: unknown = {}) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref, release } = yield* ownJob(user, id)
  yield* require_(user, "jobs/run", ref)
  if (!job.manual) return yield* Effect.fail(new Conflict({ reason: "this job is not started by hand" }))
  const agent = (yield* store((s: DefinitionStore) => s.listAgents(user.tenant))).find((a) => a.id === job.agentId)
  if (!agent) return yield* Effect.fail(new Conflict({ reason: "agent is not registered" }))
  // The one part of a run's input a person writes themselves, and only where the agent is there to talk to them.
  const { message } = yield* parse(RunBody, body)
  if (message !== undefined && !agent.conversation) {
    return yield* Effect.fail(new BadRequest({ reason: "this job takes no message" }))
  }
  const input = message === undefined ? job.input : { ...job.input, message }
  if (agent.conversation && typeof input.message !== "string") {
    return yield* Effect.fail(new BadRequest({ reason: "say something to start" }))
  }
  const limits = yield* requireRoom(job.tenant, job)
  const runId = manualRunId(job.id, yield* Effect.sync(() => randomUUID()))
  const controller = yield* ControllerTag
  yield* controller.start(runId, {
    agentId: job.agentId,
    tenant: job.tenant,
    requester: user.id,
    input,
    jobId: job.id,
    jobVersion: jobHash(job),
    // Only an admitted job gets this far, so the release in force is the admitted one.
    release: runRelease(release)
  })
  const startedAt = yield* nowIso
  yield* keepStarted({ id: runId, tenant: job.tenant, agentId: job.agentId, requester: user.id, startedAt }, limits)
  yield* store((s: AuditStore) =>
    s.appendAudit({ runId, ts: startedAt, step: "job.started", outcome: `${job.id} by ${user.id}` })
  )
  return { runId }
})

/**
 * Tests the release in force: a trial with the job's input, its versions and its keys, whose answer is checked against
 * the job's test. It writes nothing (a write ends it, recorded). Kept with the release, so admitting shows how it went.
 */
export const testRelease = Effect.fn("api.testRelease")(function*(user: User, id: JobId) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref, release } = yield* ownJob(user, id)
  yield* require_(user, "jobs/test", ref)
  return yield* startReleaseTest(job, release, user.id)
})

export const NEEDS_A_PERSON = "this agent talks with a person: try it in Chat instead"

/** The same, once it is known that whoever asks may. */
export const startReleaseTest = Effect.fnUntraced(function*(job: Job, release: ReleaseVersion, by: string) {
  if (!job.test) return yield* Effect.fail(new Conflict({ reason: "this job has no test: give it one" }))
  const agent = (yield* store((s: DefinitionStore) => s.listAgents(job.tenant))).find((a) => a.id === job.agentId)
  if (!agent) {
    return yield* Effect.fail(
      new Conflict({ reason: `agent ${job.agentId} is not registered: is a worker serving it?` })
    )
  }
  if (agent.conversation) {
    return yield* Effect.fail(new Conflict({ reason: NEEDS_A_PERSON }))
  }
  const sources = yield* tenantSources(job.tenant)
  const agents = yield* store((s: DefinitionStore) => s.listAgents(job.tenant))
  if (!(yield* workerServes(job.tenant, job, agent, sources, agents)).serves) return yield* Effect.fail(notServed)
  const limits = yield* requireRoom(job.tenant, job)
  const runId = testRunId(job.id, yield* Effect.sync(() => randomUUID()))
  const controller = yield* ControllerTag
  yield* controller.start(runId, {
    agentId: job.agentId,
    tenant: job.tenant,
    requester: by,
    input: job.input,
    jobId: job.id,
    jobVersion: jobHash(job),
    release: runRelease(release),
    trial: {}
  })
  const at = yield* nowIso
  yield* keepStarted({
    id: runId,
    tenant: job.tenant,
    agentId: job.agentId,
    requester: by,
    startedAt: at,
    trial: true
  }, limits)
  yield* store((s: DefinitionStore) =>
    s.insertReleaseTest({ tenant: job.tenant, jobId: job.id, release: release.hash, runId, by, at })
  )
  yield* store((s: AuditStore) =>
    s.appendAudit({ runId, ts: at, step: "job.tested", outcome: `${job.id} release ${release.hash} by ${by}` })
  )
  return { runId }
})

/**
 * Does `work` under the lock `key`, and fails `Unavailable` if its turn has not come within `limit`. Only the wait is
 * limited: work that has begun is waited for to its end, so that the answer says what became of it.
 */
const withTurnWithin = <A, E, R>(
  limit: Duration.Input,
  locks: LockStore,
  key: string,
  work: Effect.Effect<A, E, R>
) =>
  Effect.gen(function*() {
    // Taken by whichever comes first, the turn or the end of the wait. The other then does nothing.
    const first = yield* Deferred.make<void>()
    const inTurn = locks.withLock(
      key,
      Effect.flatMap(Deferred.succeed(first, undefined), (turn) => turn ? work : Effect.never)
    )
    const tooLate = Effect.sleep(limit).pipe(
      Effect.andThen(Deferred.succeed(first, undefined)),
      Effect.flatMap((late) =>
        late ? Effect.fail(new Unavailable({ cause: `no turn at the lock ${key} in time` })) : Effect.never
      )
    )
    return yield* Effect.raceFirst(inTurn, tooLate)
  })

const PauseBody = Schema.Struct({ paused: Schema.Boolean })
export const setJobPaused = Effect.fn("api.setJobPaused")(function*(user: User, id: JobId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/pause", ref)
  if (!job.schedule) return yield* Effect.fail(new Conflict({ reason: "this job has no schedule" }))
  const { paused } = yield* parse(PauseBody, body)
  const controller = yield* ControllerTag
  // Not while the schedules are checked or a move reads their states: a change in between would be lost. A move may
  // have begun while this waited.
  const locks: LockStore = yield* StoreTag
  yield* withTurnWithin(
    yield* PauseWaitLimit,
    locks,
    "schedules",
    Effect.andThen(
      requireAtWork(user.tenant),
      controller.setSchedulePaused(job.id, job.tenant, paused, `${paused ? "paused" : "resumed"} by ${user.id}`)
    )
  )
  const at = yield* nowIso
  yield* store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, {
      ts: at,
      step: "job.schedule",
      outcome: `${job.id} ${paused ? "paused" : "resumed"} by ${user.id}`
    })
  )
  return { ok: true, paused }
})

/** A manager admits (or re-admits after a change) a job to the catalog and assigns who may view, edit and run it. */
export const admitJob = Effect.fn("api.admitJob")(function*(user: User, id: JobId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/admit", ref)
  const { waiveApproval = [], release: seen, ...grants } = yield* parse(AdmitBodySchema, body)
  const agent = (yield* store((s: DefinitionStore) => s.listAgents(user.tenant))).find((a) => a.id === job.agentId)
  // Admitted before its agent arrived, a release would change when the agent registers and be stale at once.
  if (!agent) {
    return yield* Effect.fail(
      new Conflict({ reason: `agent ${job.agentId} is not registered: is a worker serving it?` })
    )
  }
  const sources = yield* tenantSources(job.tenant)
  // Only the person who starts a run may answer in it, so one nobody starts would wait for nobody.
  if (agent?.conversation && (job.schedule || job.push || job.a2a)) {
    return yield* Effect.fail(
      new Conflict({
        reason: "this agent talks with a person, so its job cannot have a schedule, a webhook or calls from agents"
      })
    )
  }
  const agents = yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
  const release = releaseOf(job, agent, sources, agents)
  if (seen !== release.hash) {
    return yield* Effect.fail(
      new Conflict({ reason: "this job, its agent or an API it reads changed since you looked: read it again" })
    )
  }
  // Admitted only once a worker serves the release: a console agent as it was written, the APIs as they are saved.
  const { serves, made, read } = yield* workerServes(user.tenant, job, agent, sources, agents)
  if (!serves) return yield* Effect.fail(notServed)
  const waived = [...new Set(waiveApproval)]
  if (waived.length > 0) {
    yield* require_(user, "jobs/waive", ref) // a narrower power than admitting
    // A write that cannot be repeated safely always waits for a person, so it is not one that can be waived.
    const writeTools = new Set(
      (agent?.tools ?? []).filter((t) => t.sideEffect === "write" && !t.atMostOnce).map((t) => t.name)
    )
    const bad = waived.filter((t) => !writeTools.has(t))
    if (bad.length > 0) {
      return yield* Effect.fail(
        new BadRequest({ reason: `not a write tool of this agent whose approval can be waived: ${bad.join(", ")}` })
      )
    }
  }
  // What is admitted is kept, so it can be read again whatever later happens to the names that point at it.
  yield* Effect.forEach(
    [jobVersion(job), ...made.map((d) => agentVersion(d.spec)), ...read, release],
    (v) => keepVersion(job.tenant, user.id, v),
    { discard: true }
  )
  const approvedAt = yield* nowIso
  const admission: JobAdmission = {
    tenant: job.tenant,
    jobId: job.id,
    definitionHash: jobHash(job),
    agentSpecHash: agent?.specHash,
    grants: { view: [...grants.view], edit: [...grants.edit], run: [...grants.run] },
    waivedTools: waived,
    approvedBy: user.id,
    approvedAt,
    bindingsHash: jobBindingsHash(
      yield* ScopesTag,
      yield* store((s: ConfigStore) => s.listBindings(job.tenant)),
      job,
      agent,
      sources,
      agents
    ),
    release: release.hash,
    ...(read.length > 0 ? { integrationVersions: versionsBy(read) } : {})
  }
  yield* store((s: DefinitionStore) => s.putAdmission(admission))
  yield* store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, {
      ts: approvedAt,
      step: "job.admitted",
      outcome: `${job.id} by ${user.id}; release ${release.hash}; view ${grants.view.join(",") || "-"}; edit ${
        grants.edit.join(",") || "-"
      }; run ${grants.run.join(",") || "-"}; approval waived for scheduled runs: ${waived.join(",") || "-"}`
    })
  )
  yield* reconcileSchedules(job.tenant)
  return { ok: true }
})

export const revokeJob = Effect.fn("api.revokeJob")(function*(user: User, id: JobId) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const { job, ref } = yield* ownJob(user, id)
  yield* require_(user, "jobs/admit", ref)
  yield* store((s: DefinitionStore) => s.deleteAdmission(job.tenant, job.id))
  const at = yield* nowIso
  yield* store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, { ts: at, step: "job.revoked", outcome: `${job.id} by ${user.id}` })
  )
  yield* reconcileSchedules(job.tenant)
  return { ok: true }
})
