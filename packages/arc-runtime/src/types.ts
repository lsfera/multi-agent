// DRAFT. Everything a use case declares or implements; the runtime supplies the rest.

export type SideEffect = "none" | "read" | "write";
export type Classification = "public" | "internal" | "confidential" | "restricted";

/** Pure data, so the console, the policy engine and the audit trail can all read it. */
export interface ToolDescriptor {
  name: string;
  description: string;
  sideEffect: SideEffect;
  classification: Classification;
  /** Capability an agent must hold to call this tool. */
  capability: string;
  /** Required for write tools: the implementation honors the idempotency key. */
  idempotent?: boolean;
  /** Argument names shown to approvers and reported on the run (ids and amounts only, never free text). */
  summaryFields?: string[];
  /** Argument holding the amount (money, quantity) that policy rules and approvals look at. */
  amountField?: string;
}

export interface AgentDeclaration {
  id: string;
  name: string;
  description: string;
  riskTier: string;
  tools: ToolDescriptor[];
  /** Defaults to the capabilities of all declared tools. Declare fewer to enforce least privilege. */
  capabilities?: string[];
  limits: { maxSteps: number; approvalTimeoutMs: number };
}

export type Args = Record<string, string | number | boolean>;

export interface ToolContext { runId: string; tenant: string; idempotencyKey: string }
export type ToolImpl = (args: Args, ctx: ToolContext) => Promise<Record<string, unknown>>;

export interface StepRecord { tool: string; args: Args; result: Record<string, unknown> }

export type Proposal =
  | { type: "tool"; tool: string; args: Args }
  | { type: "finish"; output: Record<string, unknown> };

/** The part that decides what to do next: a scripted function, a model call, or a framework adapter. */
export interface Brain {
  next(ctx: { agentId: string; input: Args; step: number; history: StepRecord[] }): Promise<Proposal>;
}

export type PolicyDecision = "allow" | "deny" | "require_approval";

export interface PolicyRequest {
  agent: AgentDeclaration;
  tool: ToolDescriptor;
  descriptorHash: string;
  amount: number;
  budgetRemainingPct: number;
}

export interface PolicyPort {
  decide(req: PolicyRequest): Promise<PolicyDecision>;
  /** Used inside the tool-call activity as the last gate, so a workflow bug cannot bypass policy. */
  isAllowed(req: PolicyRequest, approvalGranted: boolean): Promise<boolean>;
}

export type RunStatus = "running" | "waiting_approval" | "succeeded" | "failed" | "cancelled";
export type RunOutcome =
  | "succeeded" | "rejected" | "approval_timeout" | "denied" | "escalated" | "parked" | "step_limit" | "cancelled";

export interface RunUpdate {
  runId: string; tenant: string; agentId: string; requester: string;
  status: RunStatus; outcome?: RunOutcome; startedAt: string;
  summary: Record<string, string | number>;
}

export interface AuditRecord { runId: string; step: string; outcome: string }

export interface ApprovalRecord {
  id: string; runId: string; tenant: string; requester: string; agentId: string;
  tool: string; toolDescription: string; amount: number; summary: Record<string, string | number>;
}

/** Where runs, audit entries and approval requests go: the control API for the console, or memory in tests. */
export interface Reporter {
  run(u: RunUpdate): Promise<void>;
  audit(e: AuditRecord): Promise<void>;
  approval(a: ApprovalRecord): Promise<void>;
}

/** Optional extra notification when an approval is requested (the HITL mock in tests). */
export interface ApprovalNotifier { requested(a: ApprovalRecord): Promise<void> }

export interface RunInput {
  agentId: string;
  tenant: string;
  requester: string;
  input: Args;
  /** Test hook: overrides the declared approval timeout. */
  approvalTimeoutMs?: number;
}

export interface RunResult { status: RunOutcome; output?: Record<string, unknown> }
