// The API's types. The console takes its own from the contracts, never from here.
import type { Classification } from "@agent-platform/contracts"
import type { JobId, TenantId } from "@agent-platform/contracts"

// The shapes the console reads are Schemas in @agent-platform/contracts (views.ts); these types are derived from them,
// so the API's types and the console's checks are one definition.
export { roleNames } from "@agent-platform/contracts"
export type {
  AdmissionStatus,
  Agent,
  AgentSpecData,
  AgentTestsView,
  AgentTestView,
  ApiIntegration,
  ApiOperation,
  ApiParameter,
  ApiPreview,
  ApiTool,
  ConfigView,
  DefinitionsView,
  Grant,
  GrantPhase,
  IntegrationsView,
  JobGrants,
  JobVersions,
  JobView,
  Me,
  NewJob,
  PackPlan,
  PacksView,
  PluginInfo,
  PluginToolInfo,
  PluginView,
  Role,
  ScopeLevel,
  ScopeView,
  SettingsView,
  SlotView,
  TenantSettings,
  ToolInfo,
  User,
  VersionInfo
} from "@agent-platform/contracts"
import type { AdmissionStatus, JobGrants, ScopeLevel } from "@agent-platform/contracts"

// The runtime <-> control API wire shapes are defined once, as Schemas, in @agent-platform/contracts.
export type {
  Approval,
  ApprovalId,
  ApprovalStatus,
  AuditEntry,
  JobId,
  ListedRun,
  ModelCall,
  Run,
  RunDetail,
  RunEvent,
  RunId,
  RunStatus,
  TenantId
} from "@agent-platform/contracts"

export type DefinitionKind =
  | "agent"
  | "job"
  | "integration"
  | "release"
  | "test"
  /** A data source of db-catalog/, as it was when a release first read it. */
  | "data_source"
  /** A catalog server's reviewed entry, manifest and configuration, as it was when a release first read it. */
  | "catalog_entry"
  /** A peer of peer-catalog/ as a release first read it, or one added in the console as it was saved. */
  | "peer"
  | "skill"
  /** An agent pack as it was when a tenant uploaded or installed it. */
  | "pack"

/**
 * A manager's approval that puts a job in the catalog, with the role assignments. It is bound to the exact definition
 * (and the agent's spec, when known) that was approved: a change in git makes the admission stale until it is renewed.
 */
export interface JobAdmission {
  tenant: TenantId
  jobId: JobId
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

/** A slot bound to a secret name at a level below the organization (which lives in git, see scopes.ts). */
export interface Binding {
  tenant: TenantId
  level: Exclude<ScopeLevel, "organization">
  /** "" for the tenant level, the team name, or the job id. */
  scopeId: string
  slot: string
  secret: string
  allowOverride: boolean
  setBy: string
  setAt: string
}

// ---- API integrations: REST APIs an administrator turned into tools from their OpenAPI document ----

export type { Classification }
