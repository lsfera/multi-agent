// Shared with the console (type-only imports). DRAFT.
export type Role = "approver" | "operator" | "tenant_admin";

export interface User { id: string; tenant: string; roles: Role[]; displayName: string }

export type RunStatus = "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";

export interface Run {
  id: string; tenant: string; agentId: string; status: RunStatus; outcome?: string;
  startedAt: string; requester: string;
  summary: Record<string, string | number>; // ids and amounts only, never payload content
}

export interface AuditEntry { runId: string; ts: string; step: string; outcome: string }

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface Approval {
  id: string; runId: string; tenant: string; requester: string; amount: number;
  /** Which tool call is waiting, and what an approver should see about it (from the tool descriptor). */
  tool?: string; toolDescription?: string; summary?: Record<string, string | number>;
  status: ApprovalStatus; decidedBy?: string; decidedAt?: string; reason?: string;
}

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
