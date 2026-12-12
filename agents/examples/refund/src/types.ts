// DRAFT. Ports used by the refund agent. Mocks live in mocks.ts; real adapters come later.

export interface Order { orderId: string; amount: number; currency: string }

export type ModelStep =
  | { action: "lookup" }
  | { action: "refund"; amount: number; reason: string };

export type PolicyDecision = "allow" | "deny" | "require_approval";
export type ApprovalDecision = { approved: boolean; approver: string };

export interface Ports {
  orders: { get(orderId: string): Promise<Order> };
  model: { propose(ctx: { orderId: string; amount: number; step: number }): Promise<ModelStep> };
  policy: { decide(req: { tool: "orders.read" | "payments.refund"; amount: number }): Promise<PolicyDecision> };
  payments: { refund(req: { idempotencyKey: string; orderId: string; amount: number }): Promise<{ refundId: string }> };
  // Mock HITL: asks "a human" and later delivers the decision to the run as a signal.
  approvals: { request(req: { workflowId: string; orderId: string; amount: number }): Promise<void> };
  // Audit entries carry ids and outcomes only, never payload content.
  audit: { record(entry: AuditEntry): Promise<void> };
}

export interface AuditEntry { runId: string; step: string; outcome: string }

export interface RefundInput {
  orderId: string;
  approvalTimeoutMs: number;
  maxSteps: number;
}

export type RefundStatus =
  | "refunded" | "rejected" | "approval_timeout" | "denied"
  | "escalated" | "parked" | "step_limit" | "cancelled";

export interface RefundResult { status: RefundStatus; refundId?: string }
