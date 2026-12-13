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
export type { Approval, ApprovalStatus, AuditEntry, Run, RunStatus } from "@agent-platform/contracts"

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
  limits: { maxSteps: number; approvalTimeoutMs: number }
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
  /** Write tools whose human approval is waived for SCHEDULED runs of this job (never for runs started by hand). */
  waivedTools: string[]
}

export type AdmissionStatus = "not_admitted" | "admitted" | "stale"

/** What the console shows for a job (see service.listJobs). */
export interface JobView {
  id: string
  name: string
  description?: string
  agentId: string
  manual: boolean
  admission: {
    status: AdmissionStatus
    grants?: JobGrants
    approvedBy?: string
    approvedAt?: string
    waivedTools?: string[]
  }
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
