import type { AgentSpec, Skill } from "@agent-platform/arc-llm"
import {
  type ApprovalId,
  DEFAULT_AMOUNT_CAP,
  type JobId,
  type RunEvent,
  type RunId,
  type TenantId
} from "@agent-platform/contracts"
import { Effect } from "effect"
import { Unavailable } from "./errors"
import { approvalId, runId, tenantId } from "./ids"
import type { Job } from "./jobs"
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
} from "./types"
import { intact, type Version } from "./versions"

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

/**
 * Storage port. Effect-native: adapters (in-memory, Postgres) map their own failures to `Unavailable`,
 * so programs never see a Promise or an untyped rejection. Keep it small; add methods per use, not per table.
 */
/** A run has ended: nothing but the same last report again changes it. */
export const ENDED_STATUSES: ReadonlyArray<Run["status"]> = ["succeeded", "failed", "cancelled"]

/** Whether a report may be written over a run already known: same tenant, and the run has not ended unless the report repeats its end. */
export const reportFits = (known: Run, report: Run) =>
  known.tenant === report.tenant &&
  (!ENDED_STATUSES.includes(known.status) || (known.status === report.status && known.outcome === report.outcome))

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

/** Newest first, a run's id settling two that started together: the order of every page. Negative when a is newer. */
export const newestFirst = (a: { startedAt: string; id: string }, b: { startedAt: string; id: string }) =>
  b.startedAt.localeCompare(a.startedAt) || (b.id < a.id ? -1 : b.id > a.id ? 1 : 0)

export interface Store {
  /** Claims a write's key, once: atomic, and a claim is never given up. */
  claimWrite(w: LedgerWrite): Effect.Effect<LedgerClaim, Unavailable>
  /** Keeps the answer of a claimed write. The first answer stays. */
  completeWrite(tenant: string, key: string, result: Record<string, unknown>): Effect.Effect<void, Unavailable>
  /** One page of the tenant's runs, newest first; `before` is the last run of the page before. */
  listRuns(tenant: TenantId, page: RunsPage): Effect.Effect<ReadonlyArray<Run>, Unavailable>
  /** The runs of every tenant that have not ended. */
  listUnendedRuns(): Effect.Effect<ReadonlyArray<Run>, Unavailable>
  getRun(id: RunId): Effect.Effect<Run | undefined, Unavailable>
  /**
   * Writes a run's report. Refused (false) when the run is another tenant's, or has ended and the report says
   * anything else: a run's status only moves forward, though the same last report sent again is taken.
   */
  /** Keeps a run nothing has reported yet. False, and nothing changes, when there is one under this id. */
  insertRunIfAbsent(run: Run): Effect.Effect<boolean, Unavailable>
  upsertRun(run: Run): Effect.Effect<boolean, Unavailable>
  listAudit(runId: RunId): Effect.Effect<ReadonlyArray<AuditEntry>, Unavailable>
  appendAudit(entry: AuditEntry): Effect.Effect<void, Unavailable>
  /** The run record, in the order it was written. */
  listRunEvents(runId: RunId): Effect.Effect<ReadonlyArray<RunEvent>, Unavailable>
  /** Stores an entry once: the same id again changes nothing. */
  appendRunEvent(e: RunEvent): Effect.Effect<void, Unavailable>
  listApprovals(tenant: TenantId, status?: Approval["status"]): Effect.Effect<ReadonlyArray<Approval>, Unavailable>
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
  listAgents(tenant: TenantId): Effect.Effect<ReadonlyArray<Agent>, Unavailable>
  upsertAgent(a: Agent): Effect.Effect<void, Unavailable>
  listAdmissions(tenant: TenantId): Effect.Effect<ReadonlyArray<JobAdmission>, Unavailable>
  /** Records a manager's admission of a job, replacing an earlier one for the same job. */
  putAdmission(a: JobAdmission): Effect.Effect<void, Unavailable>
  deleteAdmission(tenant: TenantId, jobId: JobId): Effect.Effect<void, Unavailable>
  listBindings(tenant: TenantId): Effect.Effect<ReadonlyArray<Binding>, Unavailable>
  /** Sets the binding of one slot at one scope, replacing an earlier one. */
  putBinding(b: Binding): Effect.Effect<void, Unavailable>
  deleteBinding(b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">): Effect.Effect<void, Unavailable>
  /** Every tenant's grants: the installer serves them all. */
  listGrants(): Effect.Effect<ReadonlyArray<Grant>, Unavailable>
  /** Records an administrator's decision, replacing an earlier one for the same tenant and server. */
  putGrant(g: Grant): Effect.Effect<void, Unavailable>
  /** Writes progress only if no newer decision replaced the grant (same revision). Returns false otherwise. */
  updateGrant(g: Grant): Effect.Effect<boolean, Unavailable>
  deleteGrant(g: Pick<Grant, "tenant" | "serverId" | "revision">): Effect.Effect<void, Unavailable>
  listIntegrations(tenant: TenantId): Effect.Effect<ReadonlyArray<ApiIntegration>, Unavailable>
  /** Saves a new integration. False when the tenant already has one with this id: nothing is replaced. */
  insertIntegration(i: ApiIntegration): Effect.Effect<boolean, Unavailable>
  deleteIntegration(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
  listSkillDefinitions(tenant: TenantId): Effect.Effect<ReadonlyArray<SkillDefinition>, Unavailable>
  /** False when the tenant has a skill with this id already. */
  insertSkillDefinition(d: SkillDefinition): Effect.Effect<boolean, Unavailable>
  /** False when there is none: nothing is made. */
  updateSkillDefinition(d: SkillDefinition): Effect.Effect<boolean, Unavailable>
  deleteSkillDefinition(tenant: TenantId, id: string): Effect.Effect<void, Unavailable>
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
  deleteJobDefinition(tenant: TenantId, id: JobId): Effect.Effect<void, Unavailable>
  getSettings(tenant: TenantId): Effect.Effect<TenantSettings, Unavailable>
  putSettings(s: TenantSettings): Effect.Effect<void, Unavailable>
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

const bindingKey = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
  JSON.stringify([b.tenant, b.level, b.scopeId, b.slot])

const grantKey = (g: Pick<Grant, "tenant" | "serverId">) => JSON.stringify([g.tenant, g.serverId])

/** In-memory adapter for dev and tests. Fields are public so tests can seed and inspect. */
export class MemoryStore implements Store {
  runs = new Map<RunId, Run>()
  audit: AuditEntry[] = []
  events = new Map<string, RunEvent>()
  approvals = new Map<ApprovalId, Approval>()
  agents: Agent[] = []
  settings = new Map<string, TenantSettings>()
  admissions = new Map<string, JobAdmission>()
  bindings = new Map<string, Binding>()
  grants = new Map<string, Grant>()
  integrations = new Map<string, ApiIntegration>()
  agentDefinitions = new Map<string, AgentDefinition>()
  skillDefinitions = new Map<string, SkillDefinition>()
  jobDefinitions = new Map<string, JobDefinition>()
  versions = new Map<string, DefinitionVersion>()

  // Copied both ways, as a database would, so a caller cannot change what is kept.
  insertVersion = (v: DefinitionVersion) =>
    Effect.sync(() => {
      const key = JSON.stringify([v.tenant, v.kind, v.hash])
      if (this.versions.has(key)) return false
      this.versions.set(key, JSON.parse(JSON.stringify(v)))
      return true
    })
  // As in Postgres: the content comes back as stored and only if it still matches its hash; lists carry no content.
  getVersion = (tenant: TenantId, kind: DefinitionKind, hash: string) =>
    Effect.suspend((): Effect.Effect<StoredVersion | undefined, Unavailable> => {
      const found = this.versions.get(JSON.stringify([tenant, kind, hash]))
      if (!found) return Effect.succeed(undefined)
      const version: StoredVersion = structuredClone(found)
      return intact(version)
        ? Effect.succeed(version)
        : Effect.fail(new Unavailable({ cause: `stored ${kind} ${hash} does not match its hash` }))
    })
  listVersions = (tenant: TenantId, kind: DefinitionKind, name: string) =>
    Effect.sync(() =>
      [...this.versions.values()].filter((v) => v.tenant === tenant && v.kind === kind && v.name === name)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.hash.localeCompare(b.hash))
        .map(({ tenant, kind, hash, name, createdBy, createdAt }): VersionMeta => ({
          tenant,
          kind,
          hash,
          name,
          createdBy,
          createdAt
        }))
    )

  listSkillDefinitions = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.skillDefinitions.values()].filter((d) => d.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertSkillDefinition = (d: SkillDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (this.skillDefinitions.has(key)) return false
      this.skillDefinitions.set(key, d)
      return true
    })
  updateSkillDefinition = (d: SkillDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (!this.skillDefinitions.has(key)) return false
      this.skillDefinitions.set(key, d)
      return true
    })
  deleteSkillDefinition = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.skillDefinitions.delete(JSON.stringify([tenant, id]))
    })
  listAgentDefinitions = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.agentDefinitions.values()].filter((d) => d.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertAgentDefinition = (d: AgentDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (this.agentDefinitions.has(key)) return false
      this.agentDefinitions.set(key, d)
      return true
    })
  updateAgentDefinition = (d: AgentDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (!this.agentDefinitions.has(key)) return false
      this.agentDefinitions.set(key, d)
      return true
    })
  deleteAgentDefinition = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.agentDefinitions.delete(JSON.stringify([tenant, id]))
    })
  deleteAgent = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.agents = this.agents.filter((a) => !(a.id === id && a.tenant === tenant))
    })
  listAllJobDefinitions = () =>
    Effect.sync(() => [...this.jobDefinitions.values()].sort((a, b) => a.id.localeCompare(b.id)))
  listJobDefinitions = (tenant: TenantId) =>
    Effect.map(this.listAllJobDefinitions(), (all) => all.filter((d) => d.tenant === tenant))
  insertJobDefinition = (d: JobDefinition) =>
    Effect.sync(() => {
      if (this.jobDefinitions.has(d.id)) return false
      this.jobDefinitions.set(d.id, d)
      return true
    })
  updateJobDefinition = (d: JobDefinition) =>
    Effect.sync(() => {
      if (this.jobDefinitions.get(d.id)?.tenant !== d.tenant) return false
      this.jobDefinitions.set(d.id, d)
      return true
    })
  deleteJobDefinition = (tenant: TenantId, id: JobId) =>
    Effect.sync(() => {
      if (this.jobDefinitions.get(id)?.tenant === tenant) this.jobDefinitions.delete(id)
    })
  releaseTests: ReleaseTest[] = []
  insertReleaseTest = (t: ReleaseTest) =>
    Effect.sync(() => {
      this.releaseTests.push(t)
    })
  listReleaseTests = (tenant: TenantId, jobId: JobId) =>
    Effect.sync(() =>
      this.releaseTests.filter((t) => t.tenant === tenant && t.jobId === jobId).sort((a, b) => b.at.localeCompare(a.at))
    )
  agentTests = new Map<string, AgentTestRef>()
  saveAgentTest = (t: AgentTestRef) =>
    Effect.sync(() => {
      this.agentTests.set(JSON.stringify([t.tenant, t.agentId, t.id]), t)
    })
  listAgentTests = (tenant: TenantId, agentId: string) =>
    Effect.sync(() =>
      [...this.agentTests.values()].filter((t) => t.tenant === tenant && t.agentId === agentId).sort((a, b) =>
        a.id.localeCompare(b.id)
      )
    )
  deleteAgentTest = (tenant: TenantId, agentId: string, id: string) =>
    Effect.sync(() => this.agentTests.delete(JSON.stringify([tenant, agentId, id])))
  testRuns: TestRun[] = []
  insertTestRun = (t: TestRun) =>
    Effect.sync(() => {
      this.testRuns.push(t)
    })
  listTestRuns = (tenant: TenantId, agentId: string) =>
    Effect.sync(() =>
      this.testRuns.filter((t) => t.tenant === tenant && t.agentId === agentId).sort((a, b) => b.at.localeCompare(a.at))
    )

  listIntegrations = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.integrations.values()].filter((i) => i.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertIntegration = (i: ApiIntegration) =>
    Effect.sync(() => {
      const key = JSON.stringify([i.tenant, i.id])
      if (this.integrations.has(key)) return false
      this.integrations.set(key, i)
      return true
    })
  deleteIntegration = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.integrations.delete(JSON.stringify([tenant, id]))
    })

  listGrants = () => Effect.sync(() => [...this.grants.values()])
  putGrant = (g: Grant) =>
    Effect.sync(() => {
      this.grants.set(grantKey(g), g)
    })
  updateGrant = (g: Grant) =>
    Effect.sync(() => {
      if (this.grants.get(grantKey(g))?.revision !== g.revision) return false
      this.grants.set(grantKey(g), g)
      return true
    })
  deleteGrant = (g: Pick<Grant, "tenant" | "serverId" | "revision">) =>
    Effect.sync(() => {
      if (this.grants.get(grantKey(g))?.revision === g.revision) this.grants.delete(grantKey(g))
    })

  listBindings = (tenant: TenantId) => Effect.sync(() => [...this.bindings.values()].filter((b) => b.tenant === tenant))
  putBinding = (b: Binding) =>
    Effect.sync(() => {
      this.bindings.set(bindingKey(b), b)
    })
  deleteBinding = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
    Effect.sync(() => {
      this.bindings.delete(bindingKey(b))
    })

  listRuns = (tenant: TenantId, page: RunsPage) =>
    Effect.sync(() =>
      [...this.runs.values()].filter((r) => r.tenant === tenant)
        .sort(newestFirst)
        .filter((r) => page.before === undefined || newestFirst(r, page.before) > 0)
        .slice(0, page.limit)
    )
  getRun = (id: RunId) => Effect.sync(() => this.runs.get(id))
  listUnendedRuns = () => Effect.sync(() => [...this.runs.values()].filter((r) => !ENDED_STATUSES.includes(r.status)))
  insertRunIfAbsent = (run: Run) =>
    Effect.sync(() => {
      if (this.runs.has(run.id)) return false
      this.runs.set(run.id, run)
      return true
    })
  upsertRun = (run: Run) =>
    Effect.sync(() => {
      const known = this.runs.get(run.id)
      if (known && !reportFits(known, run)) return false
      // As in PostgreSQL: who asked, which agent, whose member it is and whether it is a trial are fixed when the run is
      // first reported.
      this.runs.set(
        run.id,
        known
          ? { ...known, status: run.status, outcome: run.outcome, summary: run.summary, startedAt: run.startedAt }
          : run
      )
      return true
    })
  listAudit = (runId: RunId) => Effect.sync(() => this.audit.filter((a) => a.runId === runId))
  appendAudit = (entry: AuditEntry) =>
    Effect.sync(() => {
      this.audit.push(entry)
    })
  listRunEvents = (runId: RunId) => Effect.sync(() => [...this.events.values()].filter((e) => e.runId === runId))
  private readonly writes = new Map<string, { result?: Record<string, unknown> }>()
  claimWrite = (w: LedgerWrite) =>
    Effect.sync((): LedgerClaim => {
      const id = JSON.stringify([w.tenant, w.key])
      const found = this.writes.get(id)
      if (!found) {
        this.writes.set(id, {})
        return { state: "claimed" }
      }
      return found.result ? { state: "done", result: found.result } : { state: "pending" }
    })
  completeWrite = (tenant: string, key: string, result: Record<string, unknown>) =>
    Effect.sync(() => {
      const found = this.writes.get(JSON.stringify([tenant, key]))
      if (found && !found.result) found.result = result
    })
  appendRunEvent = (e: RunEvent) =>
    Effect.sync(() => {
      if (!this.events.has(e.id)) this.events.set(e.id, e)
    })
  listApprovals = (tenant: TenantId, status?: Approval["status"]) =>
    Effect.sync(() =>
      [...this.approvals.values()].filter((a) => a.tenant === tenant && (!status || a.status === status))
    )
  listRunApprovals = (runId: RunId) => Effect.sync(() => [...this.approvals.values()].filter((a) => a.runId === runId))
  getApproval = (id: ApprovalId) => Effect.sync(() => this.approvals.get(id))
  insertApprovalIfAbsent = (a: Approval) => Effect.sync(() => {
    if (this.approvals.has(a.id)) return false
    this.approvals.set(a.id, a)
    return true
  })
  decideApproval = (decided: Approval) => Effect.sync(() => {
    const current = this.approvals.get(decided.id)
    if (!current || current.status !== "pending") return false
    this.approvals.set(decided.id, decided)
    this.undelivered.add(decided.id)
    return true
  })
  private readonly undelivered = new Set<ApprovalId>()
  listUndelivered = () =>
    Effect.sync(() => [...this.undelivered].slice(0, 100).flatMap((id) => this.approvals.get(id) ?? []))
  markDelivered = (id: ApprovalId) => Effect.sync(() => void this.undelivered.delete(id))
  listAgents = (tenant: TenantId) => Effect.sync(() => this.agents.filter((a) => a.tenant === tenant))
  upsertAgent = (a: Agent) => Effect.sync(() => {
    this.agents = [...this.agents.filter((x) => !(x.id === a.id && x.tenant === a.tenant)), a]
  })
  listAdmissions = (tenant: TenantId) =>
    Effect.sync(() => [...this.admissions.values()].filter((a) => a.tenant === tenant))
  putAdmission = (a: JobAdmission) =>
    Effect.sync(() => {
      this.admissions.set(`${a.tenant}/${a.jobId}`, a)
    })
  deleteAdmission = (tenant: TenantId, jobId: JobId) =>
    Effect.sync(() => {
      this.admissions.delete(`${tenant}/${jobId}`)
    })
  getSettings = (tenant: TenantId) =>
    // Never configured: separation of duties on, and the default cap, on.
    Effect.sync(() =>
      this.settings.get(tenant) ??
        { tenant, separationOfDuties: true, amountCapped: true, amountCap: DEFAULT_AMOUNT_CAP }
    )
  putSettings = (s: TenantSettings) =>
    Effect.sync(() => {
      this.settings.set(s.tenant, s)
    })
}

/** Demo data so the console has something to show in dev. Not used in tests unless asked. */
export function seedDemo(store: MemoryStore): void {
  const now = Date.now()
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString()
  const lookup = {
    name: "orders.get",
    description: "Read an order",
    sideEffect: "read" as const,
    classification: "internal",
    capability: "orders.read",
    summaryFields: ["orderId"]
  }
  const refund = {
    name: "payments.refund",
    description: "Refund an order payment",
    sideEffect: "write" as const,
    classification: "confidential",
    capability: "payments.refund",
    idempotent: true,
    summaryFields: ["orderId", "amount", "reason"],
    amountField: "amount"
  }
  store.agents.push(
    {
      id: "refund-agent",
      tenant: tenantId("acme"),
      name: "Refund agent",
      description: "Refunds orders after approval",
      riskTier: "standard",
      capabilities: ["orders.read", "payments.refund"],
      tools: [lookup, refund],
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    },
    {
      id: "triage-agent",
      tenant: tenantId("acme"),
      name: "Ticket triage agent",
      description: "Reads orders to triage tickets",
      riskTier: "low_trust",
      capabilities: ["orders.read"],
      tools: [lookup],
      limits: { maxSteps: 4, approvalTimeoutMs: 3_600_000 }
    }
  )
  store.runs.set(runId("run-1"), {
    id: runId("run-1"),
    tenant: tenantId("acme"),
    agentId: "refund-agent",
    status: "waiting_approval",
    startedAt: iso(120_000),
    requester: "dave",
    summary: { orderId: "order-123", amount: 120 }
  })
  store.runs.set(runId("run-2"), {
    id: runId("run-2"),
    tenant: tenantId("acme"),
    agentId: "refund-agent",
    status: "succeeded",
    startedAt: iso(3_600_000),
    requester: "erin",
    summary: { orderId: "order-98", amount: 45 }
  })
  store.audit.push(
    { runId: "run-1", ts: iso(119_000), step: "policy.read", outcome: "allow" },
    { runId: "run-1", ts: iso(118_000), step: "approval.requested", outcome: "pending" },
    { runId: "run-2", ts: iso(3_599_000), step: "approval.granted", outcome: "approved" },
    { runId: "run-2", ts: iso(3_598_000), step: "payment", outcome: "refunded" }
  )
  store.approvals.set(approvalId("appr-1"), {
    id: approvalId("appr-1"),
    runId: runId("run-1"),
    tenant: tenantId("acme"),
    requester: "dave",
    amount: 120,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund an order payment",
    summary: { orderId: "order-123", amount: 120, reason: "damaged item" }
  })
}
