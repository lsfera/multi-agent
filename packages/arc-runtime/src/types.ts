// DRAFT. Everything a use case declares or implements; the runtime supplies the rest.

export type SideEffect = "none" | "read" | "write";
export type Classification = "public" | "internal" | "confidential" | "restricted";

export type ParamType = "string" | "number" | "boolean";
/** One declared argument of a tool. Required unless `required: false`. */
export interface ParamSpec { type: ParamType; required?: boolean }

/** Pure data, so the console, the policy engine and the audit trail can all read it. */
export interface ToolDescriptor {
  name: string;
  description: string;
  sideEffect: SideEffect;
  classification: Classification;
  /** Capability an agent must hold to call this tool. */
  capability: string;
  /**
   * The arguments this tool accepts, by name. The runtime rejects a call with a missing, mistyped or extra
   * argument before policy runs, so tool code never sees `"undefined"` or `NaN` from a coerced value.
   */
  parameters: Record<string, ParamSpec>;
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
import type { Effect } from "effect";
import type { ToolFailed } from "./errors";
export type ToolImpl = (args: Args, ctx: ToolContext) => Effect.Effect<Record<string, unknown>, ToolFailed>;

export interface StepRecord { tool: string; args: Args; result: Record<string, unknown> }

export type Proposal =
  | { type: "tool"; tool: string; args: Args }
  | { type: "finish"; output: Record<string, unknown> };

export type PolicyDecision = "allow" | "deny" | "require_approval";

export interface PolicyRequest {
  agent: AgentDeclaration;
  tool: ToolDescriptor;
  descriptorHash: string;
  amount: number;
  budgetRemainingPct: number;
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

export interface RunInput {
  agentId: string;
  tenant: string;
  requester: string;
  input: Args;
  /** Test hook: overrides the declared approval timeout. */
  approvalTimeoutMs?: number;
}

export interface RunResult { status: RunOutcome; output?: Record<string, unknown> }
