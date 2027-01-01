// The shapes the API and the console share, as types derived from the Schemas of this package: one definition for what
// the API sends, what the console checks, and what the server's own code calls it.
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
  CardFailureSchema,
  ConfigViewSchema,
  DefinitionsViewSchema,
  GrantPhaseSchema,
  GrantSchema,
  HostInstallSchema,
  HostServerSchema,
  InstalledPackSchema,
  IntegrationsViewSchema,
  JobGrantsSchema,
  JobVersionsSchema,
  JobViewSchema,
  MeSchema,
  PackBlockerSchema,
  PackInstallSchema,
  PackPlanSchema,
  PackSchema,
  PackSettingSchema,
  PacksViewSchema,
  PackUploadedSchema,
  PartOfPackSchema,
  PeerClassificationSchema,
  PluginInfoSchema,
  PluginToolInfoSchema,
  PluginViewSchema,
  ReadCardRequestSchema,
  RoleSchema,
  ScopeLevelSchema,
  ScopeViewSchema,
  SettingsViewSchema,
  SlotViewSchema,
  TenantSettingsSchema,
  ToolInfoSchema,
  TriedOperationSchema,
  TryOperationSchema,
  UserSchema,
  VersionInfoSchema
} from "./views"

export type Role = typeof RoleSchema.Type
export type User = typeof UserSchema.Type
export type ToolInfo = typeof ToolInfoSchema.Type
export type Agent = typeof AgentSchema.Type
export type AgentSpecData = typeof AgentSpecDataSchema.Type
export type VersionInfo = typeof VersionInfoSchema.Type
export type DefinitionsView = typeof DefinitionsViewSchema.Type
export type TenantSettings = typeof TenantSettingsSchema.Type
export type SettingsView = typeof SettingsViewSchema.Type
export type Me = typeof MeSchema.Type
/** Which roles may do what with an admitted job. */
export type JobGrants = typeof JobGrantsSchema.Type
export type AdmissionStatus = typeof AdmissionStatusSchema.Type
export type JobVersions = typeof JobVersionsSchema.Type
/** What the console shows for a job (see service.listJobs). */
export type JobView = typeof JobViewSchema.Type
export type AgentTestsView = typeof AgentTestsViewSchema.Type
export type AgentTestView = typeof AgentTestViewSchema.Type
export type ScopeLevel = typeof ScopeLevelSchema.Type
/** One slot as one scope sees it. */
export type SlotView = typeof SlotViewSchema.Type
export type ScopeView = typeof ScopeViewSchema.Type
export type ConfigView = typeof ConfigViewSchema.Type
export type GrantPhase = typeof GrantPhaseSchema.Type
export type Grant = typeof GrantSchema.Type
export type HostInstall = typeof HostInstallSchema.Type
export type HostServer = typeof HostServerSchema.Type
export type PluginToolInfo = typeof PluginToolInfoSchema.Type
export type PluginInfo = typeof PluginInfoSchema.Type
export type PluginView = typeof PluginViewSchema.Type
export type ApiParameter = typeof ApiParameterSchema.Type
export type ApiOperation = typeof ApiOperationSchema.Type
export type ApiPreview = typeof ApiPreviewSchema.Type
export type ApiTool = typeof ApiToolSchema.Type
export type ApiIntegration = typeof ApiIntegrationSchema.Type
export type IntegrationsView = typeof IntegrationsViewSchema.Type
export type TryOperation = typeof TryOperationSchema.Type
export type TriedOperation = typeof TriedOperationSchema.Type
export type PackView = typeof PackSchema.Type
export type PackSettingView = typeof PackSettingSchema.Type
export type PacksView = typeof PacksViewSchema.Type
export type PackBlocker = typeof PackBlockerSchema.Type
export type PackInstall = typeof PackInstallSchema.Type
export type InstalledPack = typeof InstalledPackSchema.Type
export type PackPlan = typeof PackPlanSchema.Type
export type PackUploaded = typeof PackUploadedSchema.Type
export type PartOfPack = typeof PartOfPackSchema.Type
export type PeerClassification = typeof PeerClassificationSchema.Type
export type CardFailure = typeof CardFailureSchema.Type
export type ReadCardRequest = typeof ReadCardRequestSchema.Type

/** A job as the console's form sends it. */
export interface NewJob {
  id: string
  name: string
  description?: string
  agentId: string
  input: Record<string, string | number | boolean>
  manual: boolean
  /** Runs of it that may be at work at once. */
  concurrentRuns?: number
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
