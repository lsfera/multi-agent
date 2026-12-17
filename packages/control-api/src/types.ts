// Shared with the console (type-only imports). DRAFT.
import type { Classification } from "@agent-platform/contracts"
import type { JobId, TenantId } from "@agent-platform/contracts"

import type {
  AdmissionStatusSchema,
  AgentSchema,
  AgentSpecDataSchema,
  AgentTestsViewSchema,
  AgentTestViewSchema,
  ApiIntegrationSchema,
  ApiOperationSchema,
  ApiParameterSchema,
  ApiPreviewSchema,
  ApiToolSchema,
  ConfigViewSchema,
  DefinitionsViewSchema,
  GrantPhaseSchema,
  GrantSchema,
  IntegrationsViewSchema,
  JobGrantsSchema,
  JobVersionsSchema,
  JobViewSchema,
  MeSchema,
  PluginInfoSchema,
  PluginToolInfoSchema,
  PluginViewSchema,
  RoleSchema,
  ScopeLevelSchema,
  ScopeViewSchema,
  SlotViewSchema,
  TenantSettingsSchema,
  ToolInfoSchema,
  UserSchema,
  VersionInfoSchema
} from "@agent-platform/contracts"

// The shapes the console reads are Schemas in @agent-platform/contracts (views.ts); these types are derived from them,
// so the API's types and the console's checks are one definition.
export { roleNames } from "@agent-platform/contracts"
export type Role = typeof RoleSchema.Type
export type User = typeof UserSchema.Type

// The runtime <-> control API wire shapes are defined once, as Schemas, in @agent-platform/contracts.
export type {
  Approval,
  ApprovalId,
  ApprovalStatus,
  AuditEntry,
  JobId,
  ModelCall,
  Run,
  RunDetail,
  RunEvent,
  RunId,
  RunStatus,
  TenantId
} from "@agent-platform/contracts"

export type ToolInfo = typeof ToolInfoSchema.Type
export type Agent = typeof AgentSchema.Type

export type AgentSpecData = typeof AgentSpecDataSchema.Type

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
  /** A peer of peer-catalog/, as it was when a release first read it. */
  | "peer"
  | "skill"

export type VersionInfo = typeof VersionInfoSchema.Type
export type DefinitionsView = typeof DefinitionsViewSchema.Type

/** A job as the console's form sends it. */
export interface NewJob {
  id: string
  name: string
  description?: string
  agentId: string
  input: Record<string, string | number | boolean>
  manual: boolean
  schedule?:
    | { every: string; overlap: "skip" | "buffer_one" | "allow_all" }
    | { cron: string; timezone: string; overlap: "skip" | "buffer_one" | "allow_all" }
  push?: {
    format: "cloudevents" | "stripe"
    eventType: string
    secret: string
    input: Record<string, "string" | "number" | "boolean">
    ratePerMinute: number
    maxConcurrent: number
  }
  test?: { expect: Record<string, string | number | boolean> }
}

export type TenantSettings = typeof TenantSettingsSchema.Type
export type Me = typeof MeSchema.Type
/** Which roles may do what with an admitted job. */
export type JobGrants = typeof JobGrantsSchema.Type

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

export type AdmissionStatus = typeof AdmissionStatusSchema.Type

/** What the console shows for a job (see service.listJobs). */
export type JobVersions = typeof JobVersionsSchema.Type
export type JobView = typeof JobViewSchema.Type
export type AgentTestsView = typeof AgentTestsViewSchema.Type
export type AgentTestView = typeof AgentTestViewSchema.Type

export type ScopeLevel = typeof ScopeLevelSchema.Type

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

/** One slot as one scope sees it. */
export type SlotView = typeof SlotViewSchema.Type
export type ScopeView = typeof ScopeViewSchema.Type
export type ConfigView = typeof ConfigViewSchema.Type

export type GrantPhase = typeof GrantPhaseSchema.Type
export type Grant = typeof GrantSchema.Type
export type PluginToolInfo = typeof PluginToolInfoSchema.Type
export type PluginInfo = typeof PluginInfoSchema.Type
export type PluginView = typeof PluginViewSchema.Type

// ---- API integrations: REST APIs an administrator turned into tools from their OpenAPI document ----

export type { Classification }

export type ApiParameter = typeof ApiParameterSchema.Type
export type ApiOperation = typeof ApiOperationSchema.Type
export type ApiPreview = typeof ApiPreviewSchema.Type
export type ApiTool = typeof ApiToolSchema.Type
export type ApiIntegration = typeof ApiIntegrationSchema.Type
export type IntegrationsView = typeof IntegrationsViewSchema.Type
