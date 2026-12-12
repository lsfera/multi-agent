// Shared with the console (type-only imports). DRAFT.
export type Role = "approver" | "operator" | "tenant_admin";

export interface User { id: string; tenant: string; roles: Role[]; displayName: string }

export type RunStatus = "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";

export interface Run {
  id: string; tenant: string; agentId: string; status: RunStatus;
  startedAt: string; requester: string;
  summary: Record<string, string | number>; // ids and amounts only, never payload content
}

export interface AuditEntry { runId: string; ts: string; step: string; outcome: string }

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  id: string; runId: string; tenant: string; requester: string; amount: number;
  status: ApprovalStatus; decidedBy?: string; decidedAt?: string; reason?: string;
}

export interface Agent { id: string; tenant: string; name: string; riskTier: string; capabilities: string[] }

export interface TenantSettings { tenant: string; separationOfDuties: boolean }

export interface Me { user: User; settings: TenantSettings }
