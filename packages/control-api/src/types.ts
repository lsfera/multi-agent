// Shared with the console (type-only imports). DRAFT.
export type Role = "approver" | "operator" | "tenant_admin";

export interface User { id: string; tenant: string; roles: Role[]; displayName: string }

// The runtime <-> control API wire shapes are defined once, as Schemas, in @agent-platform/contracts.
export type { Approval, ApprovalStatus, AuditEntry, Run, RunStatus } from "@agent-platform/contracts";

export interface ToolInfo {
  name: string; description: string; sideEffect: "none" | "read" | "write"; classification: string;
  capability: string; idempotent?: boolean; summaryFields?: string[]; amountField?: string;
}

export interface Agent {
  id: string; tenant: string; name: string; description: string; riskTier: string;
  capabilities: string[]; tools: ToolInfo[]; limits: { maxSteps: number; approvalTimeoutMs: number };
}

export interface TenantSettings { tenant: string; separationOfDuties: boolean }

export interface Me { user: User; settings: TenantSettings }

/** What the console shows for a job (see service.listJobs). */
export interface JobView {
  id: string; name: string; description?: string; agentId: string; manual: boolean;
  schedule?: { cron?: string; every?: string; timezone?: string; overlap: string; paused?: boolean; nextRuns?: string[]; lastRunAt?: string };
}
