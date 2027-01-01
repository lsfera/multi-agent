import type { Peer } from "@agent-platform/arc-a2a/peers"
import type { AgentSpec, Skill } from "@agent-platform/arc-llm"
import {
  type ApprovalId,
  type JobId,
  type PackInstall,
  type RunEvent,
  type RunId,
  type TenantId
} from "@agent-platform/contracts"
import { Effect, type Option } from "effect"
import type { TaskState } from "../domain/a2a-task"
import { Unavailable } from "../domain/errors"
import type { StoredEvent } from "../domain/events"
import { runId } from "../domain/ids"
import type { ToolHost } from "../domain/installs"
import type { Job } from "../domain/jobs"
import type { MoveState, TenantMove } from "../domain/moves"
import type { Served, Standing } from "../domain/registrations"
import type { AllStats, AllStatsQuery, Stats, StatsQuery } from "../domain/stats"
import type { RunSums } from "../domain/sums"
import type { TurnLimits } from "../domain/turns"
import type {
  Agent,
  ApiIntegration,
  Approval,
  AuditEntry,
  Binding,
  DefinitionKind,
  Grant,
  JobAdmission,
  Run,
  TenantSettings
} from "../domain/types"
import { type Version } from "../domain/versions"

/** An agent written in the console. `updatedBy` and `updatedAt`: the last time it was saved again. */
export interface AgentDefinition {
  tenant: TenantId
  id: string
  spec: AgentSpec
  createdBy: string
  createdAt: string
  updatedBy?: string | undefined
  updatedAt?: string | undefined
}

/** A job written in the console. Its id is used once across tenants. */
export interface JobDefinition {
  tenant: TenantId
  id: JobId
  job: Job
  createdBy: string
  createdAt: string
  updatedBy?: string | undefined
  updatedAt?: string | undefined
}

/** A trial of a job's release, started to check its answer against the job's test. */
export interface ReleaseTest {
  tenant: TenantId
  jobId: JobId
  /** The release's hash. */
  release: string
  runId: RunId
  by: string
  at: string
}

/** A skill a tenant administrator wrote in the console: the text an agent reads, in force as saved. */
export interface SkillDefinition {
  readonly tenant: TenantId
  readonly id: string
  readonly skill: Skill
  readonly createdBy: string
  readonly createdAt: string
  readonly updatedBy?: string
  readonly updatedAt?: string
}

/** An agent elsewhere that a tenant admin added in the console (`peers` of a spec). */
export interface PeerDefinition {
  readonly tenant: TenantId
  readonly id: string
  readonly peer: Peer
  readonly createdBy: string
  readonly createdAt: string
  readonly updatedBy?: string
  readonly updatedAt?: string
}

/** Definitions of every kind a pack brings. */
export interface PackDefinitions {
  readonly integrations: ReadonlyArray<ApiIntegration>
  readonly skills: ReadonlyArray<SkillDefinition>
  readonly agents: ReadonlyArray<AgentDefinition>
  readonly jobs: ReadonlyArray<JobDefinition>
}

/** All that installing a pack writes: the record, every part it adds, and the audit entry. */
export interface PackWrite extends PackDefinitions {
  readonly install: PackInstall
  /** For a tenant that has the pack. A part that stays the same is in none of these. */
  readonly upgrade?: {
    /** The record this was planned from: nothing is written if it is no longer that. */
    readonly from: PackInstall
    /** Parts it has that take other content under the same id. */
    readonly changed: PackDefinitions
    readonly removed: PackInstall["parts"]
  }
  readonly audit: TenantAuditEntry
}

/** A pack a tenant uploaded as a file: its id points at a version of kind `pack`, which holds it. */
export interface PackUpload {
  readonly tenant: TenantId
  readonly id: string
  /** The pack's hash. */
  readonly hash: string
  readonly uploadedBy: string
  readonly uploadedAt: string
  /** What a list shows of it, so that listing does not read whole packs. The version is what counts. */
  readonly summary: unknown
}

/** A test an agent has: its id points at a version of kind `test`, which holds it. */
export interface AgentTestRef {
  tenant: TenantId
  agentId: string
  id: string
  /** The test's hash. */
  version: string
  createdBy: string
  createdAt: string
}

/** One run of a test, against one version of its agent. How it went is read from the run. */
export interface TestRun {
  tenant: TenantId
  agentId: string
  testId: string
  testVersion: string
  /** The agent's spec hash the test ran against. */
  agentVersion: string
  runId: RunId
  by: string
  at: string
}

/** One immutable version of a definition (see versions.ts): its content has the type its kind says. */
export type DefinitionVersion = Version & { tenant: TenantId; createdBy: string; createdAt: string }

/** What a list of versions shows: no content. */
export interface VersionMeta {
  tenant: TenantId
  kind: DefinitionKind
  hash: string
  name: string
  createdBy: string
  createdAt: string
}

/**
 * A version as stored, content included and not read against any schema: it is history, and a schema written later
 * must not decide whether it can be read. Adapters hand it out only when it still matches its hash.
 */
export interface StoredVersion extends VersionMeta {
  content: unknown
}

/** A write the platform remembers for a server that cannot (see arc-mcp's `WriteLedger`). */
export interface LedgerWrite {
  tenant: string
  key: string
  runId: string
  tool: string
}
export type LedgerClaim =
  | { state: "claimed" }
  | { state: "done"; result: Record<string, unknown> }
  | { state: "pending" }

/** Where a page of runs starts and how many it holds. */
export interface RunsPage {
  readonly limit: number
  /** The last run of the page before: this page holds the runs started before it. */
  readonly before?: { readonly startedAt: string; readonly id: string }
}

/**
 * Storage port. Effect-native: adapters (in-memory, Postgres) map their own failures to `Unavailable`,
 * so programs never see a Promise or an untyped rejection. Keep it small; add methods per use, not per table.
 */
/** The write ledger: each write of a task, sent at most once. */
export interface LedgerStore {
  /** Claims a write's key, once: atomic, and a claim is never given up. */
  claimWrite(w: LedgerWrite): Effect.Effect<LedgerClaim, Unavailable>
  /** Keeps the answer of a claimed write. The first answer stays. */
  completeWrite(tenant: string, key: string, result: Record<string, unknown>): Effect.Effect<void, Unavailable>
}

type RunInputEvent = Extract<RunEvent, { kind: "input" }>
/** In characters, as the entry is kept. A person's message is 4000 at most (`MAX_MESSAGE`). */
export const MAX_LISTED_INPUT = 10_000
/** Of the first entries of runs, what each was started with. */
export const inputsOf = (first: ReadonlyArray<RunEvent>): ReadonlyMap<RunId, RunInputEvent["input"]> =>
  new Map(first.flatMap((e) => e.kind === "input" ? [[e.runId as RunId, e.input] as const] : []))

/** Which of the tasks of one caller of one job to read (`listA2aTasks`). */
export interface A2aTasksQuery {
  readonly tenant: TenantId
  readonly job: JobId
  /** `a2a:<client>`: who asked for the runs. */
  readonly requester: string
  readonly state?: TaskState | undefined
  readonly runId?: RunId | undefined
  /** Only those whose status time is this or later. */
  readonly since?: string | undefined
  /** The last task of the page before: this page holds what comes after it. */
  readonly after?: { readonly at: string; readonly id: string } | undefined
  readonly limit: number
}

export interface A2aTasks {
  /** `at`: the status time (`statusTime`, domain/a2a-task.ts). */
  readonly tasks: ReadonlyArray<{ readonly run: Run; readonly at: string }>
  /** How many match, over all pages. */
  readonly total: number
}

/** Runs and their record. */
export interface RunStore {
  /** One page of the tenant's runs, newest first; `before` is the last run of the page before. */
  listRuns(tenant: TenantId, page: RunsPage): Effect.Effect<ReadonlyArray<Run>, Unavailable>
  /** The runs that have not ended: a tenant's (or only those of one of its jobs), or every tenant's. */
  listUnendedRuns(tenant?: TenantId, job?: JobId): Effect.Effect<ReadonlyArray<Run>, Unavailable>
  /** How many of the tenant's runs that `requester` asked for have not ended. A team counts once, as its lead's run. */
  countUnendedRuns(tenant: TenantId, requester: string): Effect.Effect<number, Unavailable>
  getRun(id: RunId): Effect.Effect<Run | undefined, Unavailable>
  /** One page of a caller's tasks of a job, the latest status time first, then by id. */
  listA2aTasks(query: A2aTasksQuery): Effect.Effect<A2aTasks, Unavailable>
  /** Keeps a run nothing has reported yet. False, and nothing changes, when there is one under this id. */
  insertRunIfAbsent(run: Run): Effect.Effect<boolean, Unavailable>
  /**
   * Writes a run's report. Refused (false) when the run is another tenant's, or has ended and the report says
   * anything else: a run's status only moves forward, though the same last report sent again is taken.
   */
  upsertRun(run: Run): Effect.Effect<boolean, Unavailable>
  /**
   * A run's first report, which asks for its turn (`nextTurns`). Kept as `running` when it may start now, else as
   * `queued`; asking again is harmless. The limits hold for any number of instances asking at once. `refused`: the id is
   * another tenant's run.
   */
  askTurn(run: Run, limits: TurnLimits): Effect.Effect<"granted" | "waits" | "refused", Unavailable>
  /**
   * Gives the places that are free to the runs that wait, and keeps a `TurnGranted` for each, by which they are told.
   * Returns how many. `max`: the tenant's limit now.
   */
  grantTurns(tenant: TenantId, max: number | undefined): Effect.Effect<number, Unavailable>
  /** The tenants with runs that have asked for their turn and wait. */
  listWaitingTenants(): Effect.Effect<ReadonlyArray<TenantId>, Unavailable>
  /**
   * How many runs a worker has something to do for, by tenant (or of one): those running, a team's members included,
   * and those no worker has taken up yet. One that waits for a person or for its turn is none. A tenant without is left
   * out.
   */
  countRunsAtWork(tenant?: TenantId): Effect.Effect<ReadonlyMap<TenantId, number>, Unavailable>
  /** How many of a tenant's runs wait for their turn, those no worker has taken up yet among them. */
  countQueuedRuns(tenant: TenantId): Effect.Effect<number, Unavailable>
  /** The run record, in the order it was written. */
  listRunEvents(runId: RunId): Effect.Effect<ReadonlyArray<RunEvent>, Unavailable>
  /**
   * What each of these runs was started with: the first entry of its record. Left out: a run that has none yet, and one
   * whose entry is longer than `MAX_LISTED_INPUT`, since a list of runs is no place to read it.
   */
  listRunInputs(runIds: ReadonlyArray<RunId>): Effect.Effect<ReadonlyMap<RunId, RunInputEvent["input"]>, Unavailable>
  /** Stores an entry once: the same id again changes nothing. */
  appendRunEvent(e: RunEvent): Effect.Effect<void, Unavailable>
}

/** What the dashboards show (docs/dashboards-plan.md): worked out of the runs when asked, but for what `countRun` keeps. */
export interface StatsStore {
  /**
   * Runs that have ended and whose record is not added up yet, the newest first. Only those that ended half a minute ago,
   * as a step that was under way when a run was stopped may still say what it did; and none of a tenant that is being
   * moved or has moved, whose rows must stay as they are.
   */
  listUncounted(limit: number): Effect.Effect<ReadonlyArray<RunId>, Unavailable>
  /** Keeps what a run's record adds up to, once: a run that is counted stays as it is. */
  countRun(id: RunId, sums: RunSums): Effect.Effect<void, Unavailable>
  /** Counts a tenant's runs and approvals (`statsOf`, domain/stats.ts, says how). */
  readStats(q: StatsQuery): Effect.Effect<Stats, Unavailable>
  /** Counts those of every tenant. */
  readAllStats(q: AllStatsQuery): Effect.Effect<AllStats, Unavailable>
}

/** An audit entry about something else of a tenant's than a run. */
export type TenantAuditEntry = Omit<AuditEntry, "runId">

/** The audit log, append-only. */
export interface AuditStore {
  listAudit(runId: RunId): Effect.Effect<ReadonlyArray<AuditEntry>, Unavailable>
  appendAudit(entry: AuditEntry): Effect.Effect<void, Unavailable>
  /** One about something else of a tenant's than a run: its settings, what it has. */
  appendTenantAudit(tenant: TenantId, entry: TenantAuditEntry): Effect.Effect<void, Unavailable>
  /**
   * Appends the entry unless the run already has one the same (time, step and words). Atomic: of any number at once,
   * one writes. Says whether it did.
   */
  appendAuditOnce(entry: AuditEntry): Effect.Effect<boolean, Unavailable>
}

export interface UntoldApprovals {
  readonly tenant: TenantId
  readonly untold: number
  /** An ISO time. */
  readonly since: string
}

/** Approvals and their delivery to the run. */
export interface ApprovalStore {
  /**
   * A tenant's approvals: those a person can still decide, the one whose time is up first at the top
   * (`soonestFirst`), then the last ones decided, the newest first, 500 in all (`MAX_APPROVALS`). One still pending
   * whose run has ended (its time was up, the run was killed) is neither.
   */
  listApprovals(tenant: TenantId, status?: Approval["status"]): Effect.Effect<ReadonlyArray<Approval>, Unavailable>
  /**
   * Those a person can still decide that the tenant's channel was not told of, in the same order and as many at most
   * (`service/notices.ts`).
   */
  listUntoldApprovals(tenant: TenantId): Effect.Effect<ReadonlyArray<Approval>, Unavailable>
  approvalsTold(ids: ReadonlyArray<ApprovalId>): Effect.Effect<void, Unavailable>
  /**
   * Which of these tenants have approvals that their channel was not told of although they were asked for `ms` ago or
   * longer, by the store's clock: how many, and when the first was asked for.
   */
  countUntoldApprovals(
    tenants: ReadonlyArray<TenantId>,
    ms: number
  ): Effect.Effect<ReadonlyArray<UntoldApprovals>, Unavailable>
  /** The approvals one run asked for. */
  listRunApprovals(runId: RunId): Effect.Effect<ReadonlyArray<Approval>, Unavailable>
  getApproval(id: ApprovalId): Effect.Effect<Approval | undefined, Unavailable>
  /** Insert unless it exists: an activity retry must not reopen a decided approval. Returns true if inserted. */
  insertApprovalIfAbsent(a: Approval): Effect.Effect<boolean, Unavailable>
  /** Atomic compare-and-set: records the decision only if the approval is still pending. Returns false otherwise. */
  decideApproval(decided: Approval): Effect.Effect<boolean, Unavailable>
  /** Decisions their run has not been told yet, of every tenant, the oldest first: at most 100. */
  listUndelivered(): Effect.Effect<ReadonlyArray<Approval>, Unavailable>
  /** The run has the decision, or has ended and needs it no longer. */
  markDelivered(id: ApprovalId): Effect.Effect<void, Unavailable>
}

/** What a tenant configures: bindings, grants and settings. */
export interface ConfigStore {
  listBindings(tenant: TenantId): Effect.Effect<ReadonlyArray<Binding>, Unavailable>
  /** Sets the binding of one slot at one scope, replacing an earlier one. */
  putBinding(b: Binding): Effect.Effect<void, Unavailable>
  deleteBinding(b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">): Effect.Effect<void, Unavailable>
  /** Every tenant's grants as they were decided. How they stand is `readGrants` (service/grants.ts). */
  listGrants(): Effect.Effect<ReadonlyArray<Grant>, Unavailable>
  /** Records an administrator's decision, replacing an earlier one for the same tenant and server. */
  putGrant(g: Grant): Effect.Effect<void, Unavailable>
  /** Drops a grant, unless a newer decision replaced it. */
  deleteGrant(g: Pick<Grant, "tenant" | "serverId" | "revision">): Effect.Effect<void, Unavailable>
  /** What the machines have of the tenants' servers (domain/installs.ts). */
  listToolHosts(): Effect.Effect<ReadonlyArray<ToolHost>, Unavailable>
  /**
   * What a machine has of a tenant's servers now, in place of what it said before; with none, it has no entry. The
   * tenant's machines that are gone (`GONE_MS`) are forgotten with it. True when that changed anything but the time.
   */
  putToolHost(h: Omit<ToolHost, "unheardMs">): Effect.Effect<boolean, Unavailable>
  getSettings(tenant: TenantId): Effect.Effect<TenantSettings, Unavailable>
  putSettings(s: TenantSettings): Effect.Effect<void, Unavailable>
}

/** Every definition under the hash of its content, append-only. */
export interface VersionStore {
  /** Keeps a version. False when it is there already: there is no way to change or remove one. */
  insertVersion(v: DefinitionVersion): Effect.Effect<boolean, Unavailable>
  getVersion(
    tenant: TenantId,
    kind: DefinitionKind,
    hash: string
  ): Effect.Effect<StoredVersion | undefined, Unavailable>
  /** Every version a name has had, newest first, without content (see `getVersion`). */
  listVersions(
    tenant: TenantId,
    kind: DefinitionKind,
    name: string
  ): Effect.Effect<ReadonlyArray<VersionMeta>, Unavailable>
}

/** What a platform is told to run: agents, admissions, integrations, skills, console agents and jobs, and the tests kept of them. */
export interface DefinitionStore {
  listAgents(tenant: TenantId): Effect.Effect<ReadonlyArray<Agent>, Unavailable>
  /** Puts an agent on record as it is, whatever is there. */
  upsertAgent(a: Agent): Effect.Effect<void, Unavailable>
  /**
   * What a worker announces, by the rule of `domain/registrations.ts`: of several versions, the one a worker began to
   * serve last. Of any number that announce a new one at once, one is told that it `changed`.
   */
  announceAgent(a: Agent, served: Served): Effect.Effect<Standing, Unavailable>
  listAdmissions(tenant: TenantId): Effect.Effect<ReadonlyArray<JobAdmission>, Unavailable>
  /** Records a manager's admission of a job, replacing an earlier one for the same job. */
  putAdmission(a: JobAdmission): Effect.Effect<void, Unavailable>
  deleteAdmission(tenant: TenantId, jobId: JobId): Effect.Effect<void, Unavailable>
  listIntegrations(tenant: TenantId): Effect.Effect<ReadonlyArray<ApiIntegration>, Unavailable>
  /** Saves a new integration. False when the tenant already has one with this id: nothing is replaced. */
  insertIntegration(i: ApiIntegration): Effect.Effect<boolean, Unavailable>
  /** Saves one again. False when the tenant has none with this id. */
  updateIntegration(i: ApiIntegration): Effect.Effect<boolean, Unavailable>
  deleteIntegration(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  listSkillDefinitions(tenant: TenantId): Effect.Effect<ReadonlyArray<SkillDefinition>, Unavailable>
  /** False when the tenant has a skill with this id already. */
  insertSkillDefinition(d: SkillDefinition): Effect.Effect<boolean, Unavailable>
  /** False when there is none: nothing is made. */
  updateSkillDefinition(d: SkillDefinition): Effect.Effect<boolean, Unavailable>
  deleteSkillDefinition(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  listPeerDefinitions(tenant: TenantId): Effect.Effect<ReadonlyArray<PeerDefinition>, Unavailable>
  /** False when the tenant has added a remote agent with this id already. */
  insertPeerDefinition(d: PeerDefinition): Effect.Effect<boolean, Unavailable>
  /** False when there is none: nothing is made. */
  updatePeerDefinition(d: PeerDefinition): Effect.Effect<boolean, Unavailable>
  deletePeerDefinition(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  listAgentDefinitions(tenant: TenantId): Effect.Effect<ReadonlyArray<AgentDefinition>, Unavailable>
  /** Saves a new one. False when the tenant already has one with this id: nothing is replaced. */
  insertAgentDefinition(d: AgentDefinition): Effect.Effect<boolean, Unavailable>
  /** Saves one again. False when the tenant has none with this id: nothing is made. */
  updateAgentDefinition(d: AgentDefinition): Effect.Effect<boolean, Unavailable>
  deleteAgentDefinition(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  /** Forgets what a worker registered. */
  deleteAgent(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  listJobDefinitions(tenant: TenantId): Effect.Effect<ReadonlyArray<JobDefinition>, Unavailable>
  /** Every tenant's: schedules are set for all of them at once. */
  listAllJobDefinitions(): Effect.Effect<ReadonlyArray<JobDefinition>, Unavailable>
  /** The job made under this id, whoever's: an id is one job's across all tenants. */
  getJobDefinition(id: string): Effect.Effect<JobDefinition | undefined, Unavailable>
  /** False when any tenant already has a job with this id. */
  insertJobDefinition(d: JobDefinition): Effect.Effect<boolean, Unavailable>
  /** Saves one again, in its own tenant only. False when that tenant has no job with this id. */
  updateJobDefinition(d: JobDefinition): Effect.Effect<boolean, Unavailable>
  /** Keeps a test of a release. There is no way to change or remove one. */
  insertReleaseTest(t: ReleaseTest): Effect.Effect<void, Unavailable>
  /** The tests of a job's releases, newest first. */
  listReleaseTests(tenant: TenantId, jobId: JobId): Effect.Effect<ReadonlyArray<ReleaseTest>, Unavailable>
  /** Points a test id at a version, keeping a test again under its id. */
  saveAgentTest(t: AgentTestRef): Effect.Effect<void, Unavailable>
  listAgentTests(tenant: TenantId, agentId: string): Effect.Effect<ReadonlyArray<AgentTestRef>, Unavailable>
  /** False when there was none. Its versions stay. */
  deleteAgentTest(tenant: TenantId, agentId: string, id: string): Effect.Effect<boolean, Unavailable>
  insertTestRun(t: TestRun): Effect.Effect<void, Unavailable>
  /** The runs of an agent's tests, newest first. */
  listTestRuns(tenant: TenantId, agentId: string): Effect.Effect<ReadonlyArray<TestRun>, Unavailable>
  /** With the keys bound to this job alone. */
  deleteJobDefinition(tenant: TenantId, id: JobId): Effect.Effect<void, Unavailable>
}

/** The packs a tenant has, and the files it uploaded. */
export interface PackStore {
  listPackInstalls(tenant: TenantId): Effect.Effect<ReadonlyArray<PackInstall>, Unavailable>
  /**
   * Writes all of it, or nothing and false: when the tenant has the pack already (for an upgrade: when its record is no
   * longer the one planned from), or an id of a part is taken. An admission left by an earlier job of one of its ids goes
   * in the same write. A removed part takes with it what `removePack` says.
   */
  installPack(w: PackWrite): Effect.Effect<boolean, Unavailable>
  /**
   * Takes the record and every part away, with the audit entry: of a job its admission, of an agent its tests and what a
   * worker registered. Versions, runs and what was audited stay. False, and nothing is written, unless the record is
   * still this one.
   */
  removePack(install: PackInstall, audit: TenantAuditEntry): Effect.Effect<boolean, Unavailable>
  /** Takes the record away, with its audit entry, and leaves the parts. False, and nothing is written, without one. */
  detachPack(tenant: TenantId, packId: string, audit: TenantAuditEntry): Effect.Effect<boolean, Unavailable>
  listPackUploads(tenant: TenantId): Effect.Effect<ReadonlyArray<PackUpload>, Unavailable>
  /**
   * Points the id at an uploaded pack, a newer file replacing an earlier one, with its audit entry. Its version is kept
   * first.
   */
  putPackUpload(u: PackUpload, audit: TenantAuditEntry): Effect.Effect<void, Unavailable>
  /** With its audit entry. False, and nothing is written, when there was none. Its version stays. */
  deletePackUpload(tenant: TenantId, id: string, audit: TenantAuditEntry): Effect.Effect<boolean, Unavailable>
}

/**
 * The facts the store kept with the writes that made them (domain/events.ts), until each handler has met them. A write
 * that took effect and its events are kept together or not at all.
 */
export interface OutboxStore {
  /**
   * Events not yet delivered and due, oldest first: leaving out those whose last failure is too recent (`waitAfter`),
   * and the later ones of a run behind one that waits or is parked. Parked ones (`MAX_DELIVERY_ATTEMPTS`) come last.
   */
  pendingEvents(limit: number): Effect.Effect<ReadonlyArray<StoredEvent>, Unavailable>
  /** A handler has taken it (kept by name, so a retry does not send it again to that handler). */
  eventTaken(id: string, handler: string): Effect.Effect<void, Unavailable>
  /** Every handler has taken it. */
  eventDelivered(id: string): Effect.Effect<void, Unavailable>
  /** A handler failed on it: counted, and tried again after a wait. Returns how many failures it has now. */
  eventFailed(id: string): Effect.Effect<number, Unavailable>
  /** How many are parked: they failed too often, and wait for their cause to be over or for a person. */
  countParkedEvents(): Effect.Effect<number, Unavailable>
  /** Takes away what was delivered before `before` (an ISO time), and says how many. Parked events stay. */
  pruneEvents(before: string): Effect.Effect<number, Unavailable>
}

/**
 * Work that must not overlap, across API instances. `withLock(key, effect)` runs the effect once it holds the lock named
 * `key`, and lets go when it ends, fails or is interrupted (a time limit); waiting is interruptible too. PostgreSQL:
 * an advisory lock on a connection of its own, taken by trying and not by waiting, so a waiter holds no connection.
 * The holder keeps one connection for the length of the effect, so the pool needs room for the locks held at once.
 * Never ask for a lock while holding one: `withLock` dies then, rather than wait for ever under load.
 */
export interface LockStore {
  withLock<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Unavailable, R>
  /**
   * Runs the effect only if the lock is free right now, and says so with none when it is not (no waiting). For work one
   * instance at a time need do, and that the others may skip: a sweep. The lock is let go when the effect ends, so an
   * instance that dies is replaced by the next one that asks.
   */
  withLockIfFree<A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<Option.Option<A>, E | Unavailable, R>
}

/** Which tenants are being moved to another installation, or were (domain/moves.ts). */
export interface MoveStore {
  /** None for a tenant that nobody is moving. */
  getMove(tenant: TenantId): Effect.Effect<TenantMove | undefined, Unavailable>
  listMoves(): Effect.Effect<ReadonlyArray<TenantMove>, Unavailable>
  /** Writes it if the tenant still stands at `from` (undefined: nobody is moving it), and says whether it did. */
  setMove(from: MoveState | undefined, move: TenantMove): Effect.Effect<boolean, Unavailable>
  /** Takes the record away: the tenant is at work. False unless it stood at `from`. */
  endMove(tenant: TenantId, from: MoveState): Effect.Effect<boolean, Unavailable>
}

/** Whether the database answers: readiness asks it (edge/health.ts). */
export interface HealthStore {
  ping(): Effect.Effect<void, Unavailable>
}

export interface Store
  extends
    LedgerStore,
    RunStore,
    StatsStore,
    AuditStore,
    ApprovalStore,
    ConfigStore,
    VersionStore,
    DefinitionStore,
    PackStore,
    OutboxStore,
    LockStore,
    MoveStore,
    HealthStore
{}

export { demoData, seedDemo, seedDemoInto } from "./demo-data"
export { MemoryStore } from "./memory-store"
// Re-exported so importers keep one place. These modules import only types from this one: keep it so (no runtime cycle).
export { newestFirst } from "./store-rules"
