// Shared with the console (type-only imports). DRAFT.
export const roleNames = ["approver", "operator", "tenant_admin", "manager"] as const
export type Role = (typeof roleNames)[number]

export interface User {
  id: string
  tenant: string
  roles: Role[]
  displayName: string
}

// The runtime <-> control API wire shapes are defined once, as Schemas, in @agent-platform/contracts.
import type { Approval, AuditEntry, Run, RunEvent } from "@agent-platform/contracts"
export type {
  Approval,
  ApprovalStatus,
  AuditEntry,
  ModelCall,
  Run,
  RunEvent,
  RunStatus
} from "@agent-platform/contracts"

/** Everything there is to show about one run, as far as the reader may see and do it. */
export interface RunDetail {
  run: Run
  audit: AuditEntry[]
  /** The run record, in the order it was written. */
  events: RunEvent[]
  /** The approvals it asked for. `canDecide`: still pending, and this reader may decide it. */
  approvals: Array<Approval & { canDecide?: boolean }>
  canKill: boolean
  /** Present when this reader started the run: they may end it, and answer the question at `question` if there is one. */
  reply?: { question?: number }
  /** The run's trace, and where to open it when the deployment says. */
  trace: { id: string; url?: string }
}

export interface ToolInfo {
  name: string
  description: string
  sideEffect: "none" | "read" | "write"
  classification: string
  capability: string
  idempotent?: boolean
  summaryFields?: string[]
  amountField?: string
}

export interface Agent {
  id: string
  tenant: string
  name: string
  description: string
  riskTier: string
  capabilities: string[]
  tools: ToolInfo[]
  specHash?: string
  /** It talks with a person: starting it takes a first message, and it may ask for more. */
  conversation?: boolean
  /** The version of each API integration the worker serves the agent with. */
  integrations?: Readonly<Record<string, string>>
  /** "console": made in the console rather than in git. */
  source?: "console"
  limits: { maxSteps: number; approvalTimeoutMs: number }
}

/** What a console agent says: the shape of a file in agents/specs. */
export interface AgentSpecData {
  id: string
  name: string
  description: string
  riskTier: string
  conversation?: boolean
  instructions: string
  tools: readonly string[]
  output: Readonly<
    Record<
      string,
      { type: "string" | "number" | "boolean"; description: string; enum?: readonly string[]; required?: boolean }
    >
  >
  limits: {
    maxSteps: number
    approvalTimeoutMs: number
    inputTimeoutMs?: number
    maxTotalTokens?: number
    maxRepairs?: number
  }
  model: { provider?: string; id: string; maxTokens?: number; effort?: "low" | "medium" | "high" | "xhigh" | "max" }
}

export type DefinitionKind = "agent" | "job" | "integration" | "release"

/** One version in the history of a name. */
export interface VersionInfo {
  hash: string
  createdBy: string
  createdAt: string
}

/** What the console's forms start from (see definitions.ts). */
export interface DefinitionsView {
  /** `ready`: a worker has picked up this version. */
  agents: Array<
    { id: string; spec: AgentSpecData; version: string; createdBy: string; createdAt: string; ready: boolean }
  >
  /** Every agent a job may name. */
  agentIds: string[]
  /** What an agent may be given: the operations of the saved API integrations. `writes`: it changes something. */
  tools: Array<{ name: string; description: string; classification: string; writes?: boolean }>
  canCreate: boolean
}

/** A job as the console's form sends it. */
export interface NewJob {
  id: string
  name: string
  description?: string
  agentId: string
  input: Record<string, string | number | boolean>
  manual: boolean
  schedule?: { every: string; overlap: "skip" | "buffer_one" | "allow_all" }
  test?: { expect: Record<string, string | number | boolean> }
}

export interface TenantSettings {
  tenant: string
  separationOfDuties: boolean
}

export interface Me {
  user: User
  settings: TenantSettings
}

/** Which roles may do what with an admitted job. */
export interface JobGrants {
  view: Role[]
  edit: Role[]
  run: Role[]
}

/**
 * A manager's approval that puts a job in the catalog, with the role assignments. It is bound to the exact definition
 * (and the agent's spec, when known) that was approved: a change in git makes the admission stale until it is renewed.
 */
export interface JobAdmission {
  tenant: string
  jobId: string
  definitionHash: string
  agentSpecHash?: string
  grants: JobGrants
  approvedBy: string
  approvedAt: string
  /** Which keys the job's runs used when admitted (names and levels). Another binding makes the admission stale. */
  bindingsHash?: string
  /**
   * The release admitted: the hash of the exact versions of the job, its agent and the APIs it reads. Another one in
   * force makes the admission stale, and so does none recorded. Every run of the job is held to it.
   */
  release?: string
  /** Which version of each API integration the agent read, so they can be read again. */
  integrationVersions?: Readonly<Record<string, string>>
  /** Write tools whose human approval is waived for SCHEDULED runs of this job (never for runs started by hand). */
  waivedTools: string[]
}

export type AdmissionStatus = "not_admitted" | "admitted" | "stale"

/** What the console shows for a job (see service.listJobs). */
export interface JobVersions {
  release?: string | undefined
  job: string
  agent?: string | undefined
  integrations?: Readonly<Record<string, string>> | undefined
}

export interface JobView {
  id: string
  name: string
  description?: string
  agentId: string
  manual: boolean
  /** Where the definition lives: a file in git, or made in the console. */
  origin: "git" | "console"
  /** What every run is given, and what the agent may do: what a manager admits. */
  input: Record<string, string | number | boolean>
  agent?: { name: string; tools: string[]; instructions?: string }
  /** What to check an answer against, when the job says. */
  test?: { expect: Record<string, string | number | boolean> }
  /** The release a manager would admit now: the manager sends it back, so what is admitted is what was looked at. */
  release: string
  admission: {
    status: AdmissionStatus
    grants?: JobGrants
    approvedBy?: string
    approvedAt?: string
    waivedTools?: string[]
    /** What was admitted, by hash: each can be read back. */
    versions?: JobVersions
  }
  /** The agent talks with a person: the job is started with a first message. */
  chat: boolean
  /** Write tools of the agent: the ones a manager may waive approval for. */
  writeTools: string[]
  push?: { eventType: string; ratePerMinute: number; maxConcurrent: number }
  schedule?: {
    cron?: string
    every?: string
    timezone?: string
    overlap: string
    paused?: boolean
    nextRuns?: string[]
    lastRunAt?: string
  }
}

export type ScopeLevel = "organization" | "tenant" | "team" | "job"

/** A slot bound to a secret name at a level below the organization (which lives in git, see scopes.ts). */
export interface Binding {
  tenant: string
  level: Exclude<ScopeLevel, "organization">
  /** "" for the tenant level, the team name, or the job id. */
  scopeId: string
  slot: string
  secret: string
  allowOverride: boolean
  setBy: string
  setAt: string
}

/** One slot as one scope sees it. */
export interface SlotView {
  slot: string
  /** What applies here, and where it was set. Absent: nothing is bound, so anything needing it fails. */
  effective?: { level: ScopeLevel; secret: string }
  /** The binding made at exactly this scope, if any. */
  own?: { secret: string; allowOverride: boolean; setBy: string; setAt: string }
  canSet: boolean
}
export interface ScopeView {
  level: Exclude<ScopeLevel, "organization">
  scopeId: string
  slots: SlotView[]
}
export interface ConfigView {
  levels: ScopeLevel[]
  /** Secret names this tenant may bind. Never values. */
  secrets: string[]
  scopes: ScopeView[]
}

export type GrantPhase = "pending" | "installing" | "ready" | "failed"

/** A tenant administrator's decision to run a catalog server, and what the installer has done about it. */
export interface Grant {
  tenant: string
  serverId: string
  /** The catalog entry that was reviewed. Anything else is not installed. */
  entryHash: string
  /** The tools agents may use, a subset of the entry's. */
  tools: string[]
  reason: string
  grantedBy: string
  grantedAt: string
  desired: "installed" | "removed"
  /** Bumped by every administrator decision, so a late report about an earlier one is refused. */
  revision: number
  phase: GrantPhase
  steps: string[]
  detail?: string
  url?: string
  healthy?: boolean
  updatedAt: string
}

export interface PluginToolInfo {
  name: string
  description: string
  sideEffect: "none" | "read"
  classification: string
  capability: string
  parameters: Record<string, { type: "string" | "number" | "boolean"; description?: string; required?: boolean }>
}

/** What a catalog entry is, for review before anything runs. */
export interface PluginInfo {
  id: string
  title: string
  publisher: string
  description: string
  license: string
  version: string
  image: string
  source: string
  hash: string
  assessment: string[]
  secrets: Array<{ slot: string; description: string }>
  tools: PluginToolInfo[]
}

export interface PluginView extends PluginInfo {
  grant?: Grant
  /** The catalog changed since the grant: it needs a new one. */
  stale: boolean
  /** Agents of this tenant that declare one of its tools. */
  usedBy: string[]
  canGrant: boolean
}

// ---- API integrations: REST APIs an administrator turned into tools from their OpenAPI document ----

export type Classification = "public" | "internal" | "confidential" | "restricted"

export interface ApiParameter {
  name: string
  in: "path" | "query" | "body"
  type: "string" | "integer" | "number" | "boolean"
  required: boolean
  enum?: readonly string[]
  description?: string
}

export interface ApiOperation {
  id: string
  method: string
  path: string
  summary: string
  parameters: readonly ApiParameter[]
  /** Why it cannot be offered as a tool. */
  unsupported?: string
}

/** What a document contains, before anything is chosen. */
export interface ApiPreview {
  title: string
  suggestedBaseUrl?: string
  operations: readonly ApiOperation[]
}

export interface ApiTool {
  name: string
  operationId: string
  path: string
  description: string
  classification: Classification
  capability: string
  parameters: readonly ApiParameter[]
  /** Absent: GET. A POST changes something, and policy asks a person before each call. */
  method?: "GET" | "POST"
  /** The parameter holding the money at stake, which policy limits and approvers see. */
  amountParam?: string
}

/** A saved integration. Only what was chosen is kept; the document it came from is not. */
export interface ApiIntegration {
  tenant: string
  id: string
  title: string
  baseUrl: string
  /** Absent: the API takes no key. The header it goes in, and the secret NAME that holds it. */
  subscription?: { header: string; secret: string }
  tools: readonly ApiTool[]
  createdBy: string
  createdAt: string
}

export interface IntegrationsView {
  /** `keyPermitted` is false when the key may no longer be sent to this host. */
  integrations: Array<ApiIntegration & { keyPermitted: boolean; version: string }>
  canCreate: boolean
  /** Secrets that may be used as an API key, each with the only hosts it may be sent to. Never values. */
  keys: Array<{ secret: string; hosts: readonly string[] }>
}
