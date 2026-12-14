import type { AgentSpec } from "@agent-platform/arc-llm"
import type { RunEvent } from "@agent-platform/contracts"
import { Effect } from "effect"
import type { Unavailable } from "./errors"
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

/** An agent written in the console. */
export interface AgentDefinition {
  tenant: string
  id: string
  spec: AgentSpec
  createdBy: string
  createdAt: string
}

/** A job written in the console. Its id is used once across tenants. */
export interface JobDefinition {
  tenant: string
  id: string
  job: Job
  createdBy: string
  createdAt: string
}

/** One immutable version of a definition (see versions.ts). */
export interface DefinitionVersion {
  tenant: string
  kind: DefinitionKind
  hash: string
  name: string
  content: unknown
  createdBy: string
  createdAt: string
}

/**
 * Storage port. Effect-native: adapters (in-memory, Postgres) map their own failures to `Unavailable`,
 * so programs never see a Promise or an untyped rejection. Keep it small; add methods per use, not per table.
 */
export interface Store {
  listRuns(tenant: string): Effect.Effect<Run[], Unavailable>
  getRun(id: string): Effect.Effect<Run | undefined, Unavailable>
  upsertRun(run: Run): Effect.Effect<void, Unavailable>
  listAudit(runId: string): Effect.Effect<AuditEntry[], Unavailable>
  appendAudit(entry: AuditEntry): Effect.Effect<void, Unavailable>
  /** The run record, in the order it was written. */
  listRunEvents(runId: string): Effect.Effect<RunEvent[], Unavailable>
  /** Stores an entry once: the same id again changes nothing. */
  appendRunEvent(e: RunEvent): Effect.Effect<void, Unavailable>
  listApprovals(tenant: string, status?: Approval["status"]): Effect.Effect<Approval[], Unavailable>
  /** The approvals one run asked for. */
  listRunApprovals(runId: string): Effect.Effect<Approval[], Unavailable>
  getApproval(id: string): Effect.Effect<Approval | undefined, Unavailable>
  /** Insert unless it exists: an activity retry must not reopen a decided approval. Returns true if inserted. */
  insertApprovalIfAbsent(a: Approval): Effect.Effect<boolean, Unavailable>
  /** Atomic compare-and-set: records the decision only if the approval is still pending. Returns false otherwise. */
  decideApproval(decided: Approval): Effect.Effect<boolean, Unavailable>
  listAgents(tenant: string): Effect.Effect<Agent[], Unavailable>
  upsertAgent(a: Agent): Effect.Effect<void, Unavailable>
  listAdmissions(tenant: string): Effect.Effect<JobAdmission[], Unavailable>
  /** Records a manager's admission of a job, replacing an earlier one for the same job. */
  putAdmission(a: JobAdmission): Effect.Effect<void, Unavailable>
  deleteAdmission(tenant: string, jobId: string): Effect.Effect<void, Unavailable>
  listBindings(tenant: string): Effect.Effect<Binding[], Unavailable>
  /** Sets the binding of one slot at one scope, replacing an earlier one. */
  putBinding(b: Binding): Effect.Effect<void, Unavailable>
  deleteBinding(b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">): Effect.Effect<void, Unavailable>
  /** Every tenant's grants: the installer serves them all. */
  listGrants(): Effect.Effect<Grant[], Unavailable>
  /** Records an administrator's decision, replacing an earlier one for the same tenant and server. */
  putGrant(g: Grant): Effect.Effect<void, Unavailable>
  /** Writes progress only if no newer decision replaced the grant (same revision). Returns false otherwise. */
  updateGrant(g: Grant): Effect.Effect<boolean, Unavailable>
  deleteGrant(g: Pick<Grant, "tenant" | "serverId" | "revision">): Effect.Effect<void, Unavailable>
  listIntegrations(tenant: string): Effect.Effect<ApiIntegration[], Unavailable>
  /** Saves a new integration. False when the tenant already has one with this id: nothing is replaced. */
  insertIntegration(i: ApiIntegration): Effect.Effect<boolean, Unavailable>
  deleteIntegration(tenant: string, id: string): Effect.Effect<void, Unavailable>
  listAgentDefinitions(tenant: string): Effect.Effect<AgentDefinition[], Unavailable>
  /** Saves a new one. False when the tenant already has one with this id: nothing is replaced. */
  insertAgentDefinition(d: AgentDefinition): Effect.Effect<boolean, Unavailable>
  deleteAgentDefinition(tenant: string, id: string): Effect.Effect<void, Unavailable>
  /** Forgets what a worker registered. */
  deleteAgent(tenant: string, id: string): Effect.Effect<void, Unavailable>
  listJobDefinitions(tenant: string): Effect.Effect<JobDefinition[], Unavailable>
  /** Every tenant's: schedules are set for all of them at once. */
  listAllJobDefinitions(): Effect.Effect<JobDefinition[], Unavailable>
  /** False when any tenant already has a job with this id. */
  insertJobDefinition(d: JobDefinition): Effect.Effect<boolean, Unavailable>
  deleteJobDefinition(tenant: string, id: string): Effect.Effect<void, Unavailable>
  getSettings(tenant: string): Effect.Effect<TenantSettings, Unavailable>
  putSettings(s: TenantSettings): Effect.Effect<void, Unavailable>
  /** Keeps a version. False when it is there already: there is no way to change or remove one. */
  insertVersion(v: DefinitionVersion): Effect.Effect<boolean, Unavailable>
  getVersion(
    tenant: string,
    kind: DefinitionKind,
    hash: string
  ): Effect.Effect<DefinitionVersion | undefined, Unavailable>
  /** Every version a name has had, newest first. */
  listVersions(tenant: string, kind: DefinitionKind, name: string): Effect.Effect<DefinitionVersion[], Unavailable>
}

const bindingKey = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
  JSON.stringify([b.tenant, b.level, b.scopeId, b.slot])

const grantKey = (g: Pick<Grant, "tenant" | "serverId">) => JSON.stringify([g.tenant, g.serverId])

/** In-memory adapter for dev and tests. Fields are public so tests can seed and inspect. */
export class MemoryStore implements Store {
  runs = new Map<string, Run>()
  audit: AuditEntry[] = []
  events = new Map<string, RunEvent>()
  approvals = new Map<string, Approval>()
  agents: Agent[] = []
  settings = new Map<string, TenantSettings>()
  admissions = new Map<string, JobAdmission>()
  bindings = new Map<string, Binding>()
  grants = new Map<string, Grant>()
  integrations = new Map<string, ApiIntegration>()
  agentDefinitions = new Map<string, AgentDefinition>()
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
  getVersion = (tenant: string, kind: DefinitionKind, hash: string) =>
    Effect.sync(() => {
      const found = this.versions.get(JSON.stringify([tenant, kind, hash]))
      return found && structuredClone(found)
    })
  listVersions = (tenant: string, kind: DefinitionKind, name: string) =>
    Effect.sync(() =>
      [...this.versions.values()].filter((v) => v.tenant === tenant && v.kind === kind && v.name === name)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.hash.localeCompare(b.hash))
        .map((v) => structuredClone(v))
    )

  listAgentDefinitions = (tenant: string) =>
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
  deleteAgentDefinition = (tenant: string, id: string) =>
    Effect.sync(() => {
      this.agentDefinitions.delete(JSON.stringify([tenant, id]))
    })
  deleteAgent = (tenant: string, id: string) =>
    Effect.sync(() => {
      this.agents = this.agents.filter((a) => !(a.id === id && a.tenant === tenant))
    })
  listAllJobDefinitions = () =>
    Effect.sync(() => [...this.jobDefinitions.values()].sort((a, b) => a.id.localeCompare(b.id)))
  listJobDefinitions = (tenant: string) =>
    Effect.map(this.listAllJobDefinitions(), (all) => all.filter((d) => d.tenant === tenant))
  insertJobDefinition = (d: JobDefinition) =>
    Effect.sync(() => {
      if (this.jobDefinitions.has(d.id)) return false
      this.jobDefinitions.set(d.id, d)
      return true
    })
  deleteJobDefinition = (tenant: string, id: string) =>
    Effect.sync(() => {
      if (this.jobDefinitions.get(id)?.tenant === tenant) this.jobDefinitions.delete(id)
    })

  listIntegrations = (tenant: string) =>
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
  deleteIntegration = (tenant: string, id: string) =>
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

  listBindings = (tenant: string) => Effect.sync(() => [...this.bindings.values()].filter((b) => b.tenant === tenant))
  putBinding = (b: Binding) =>
    Effect.sync(() => {
      this.bindings.set(bindingKey(b), b)
    })
  deleteBinding = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
    Effect.sync(() => {
      this.bindings.delete(bindingKey(b))
    })

  listRuns = (tenant: string) => Effect.sync(() =>
    [...this.runs.values()].filter((r) => r.tenant === tenant)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  )
  getRun = (id: string) => Effect.sync(() => this.runs.get(id))
  upsertRun = (run: Run) =>
    Effect.sync(() => {
      this.runs.set(run.id, run)
    })
  listAudit = (runId: string) => Effect.sync(() => this.audit.filter((a) => a.runId === runId))
  appendAudit = (entry: AuditEntry) =>
    Effect.sync(() => {
      this.audit.push(entry)
    })
  listRunEvents = (runId: string) => Effect.sync(() => [...this.events.values()].filter((e) => e.runId === runId))
  appendRunEvent = (e: RunEvent) =>
    Effect.sync(() => {
      if (!this.events.has(e.id)) this.events.set(e.id, e)
    })
  listApprovals = (tenant: string, status?: Approval["status"]) =>
    Effect.sync(() =>
      [...this.approvals.values()].filter((a) => a.tenant === tenant && (!status || a.status === status))
    )
  listRunApprovals = (runId: string) => Effect.sync(() => [...this.approvals.values()].filter((a) => a.runId === runId))
  getApproval = (id: string) => Effect.sync(() => this.approvals.get(id))
  insertApprovalIfAbsent = (a: Approval) => Effect.sync(() => {
    if (this.approvals.has(a.id)) return false
    this.approvals.set(a.id, a)
    return true
  })
  decideApproval = (decided: Approval) => Effect.sync(() => {
    const current = this.approvals.get(decided.id)
    if (!current || current.status !== "pending") return false
    this.approvals.set(decided.id, decided)
    return true
  })
  listAgents = (tenant: string) => Effect.sync(() => this.agents.filter((a) => a.tenant === tenant))
  upsertAgent = (a: Agent) => Effect.sync(() => {
    this.agents = [...this.agents.filter((x) => !(x.id === a.id && x.tenant === a.tenant)), a]
  })
  listAdmissions = (tenant: string) =>
    Effect.sync(() => [...this.admissions.values()].filter((a) => a.tenant === tenant))
  putAdmission = (a: JobAdmission) =>
    Effect.sync(() => {
      this.admissions.set(`${a.tenant}/${a.jobId}`, a)
    })
  deleteAdmission = (tenant: string, jobId: string) =>
    Effect.sync(() => {
      this.admissions.delete(`${tenant}/${jobId}`)
    })
  getSettings = (tenant: string) => Effect.sync(() => this.settings.get(tenant) ?? { tenant, separationOfDuties: true }) // safe default: on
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
      tenant: "acme",
      name: "Refund agent",
      description: "Refunds orders after approval",
      riskTier: "standard",
      capabilities: ["orders.read", "payments.refund"],
      tools: [lookup, refund],
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    },
    {
      id: "triage-agent",
      tenant: "acme",
      name: "Ticket triage agent",
      description: "Reads orders to triage tickets",
      riskTier: "low_trust",
      capabilities: ["orders.read"],
      tools: [lookup],
      limits: { maxSteps: 4, approvalTimeoutMs: 3_600_000 }
    }
  )
  store.runs.set("run-1", {
    id: "run-1",
    tenant: "acme",
    agentId: "refund-agent",
    status: "waiting_approval",
    startedAt: iso(120_000),
    requester: "dave",
    summary: { orderId: "order-123", amount: 120 }
  })
  store.runs.set("run-2", {
    id: "run-2",
    tenant: "acme",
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
  store.approvals.set("appr-1", {
    id: "appr-1",
    runId: "run-1",
    tenant: "acme",
    requester: "dave",
    amount: 120,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund an order payment",
    summary: { orderId: "order-123", amount: 120, reason: "damaged item" }
  })
}
