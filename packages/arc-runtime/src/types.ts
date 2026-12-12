// DRAFT. Everything a use case declares or implements; the runtime supplies the rest.

import type { Effect } from "effect";
import type { ToolFailed } from "./errors";
import type {
  AgentDeclarationSchema, ArgsSchema, ClassificationSchema, ParamSpecSchema, ProposalSchema, RunInputSchema, SideEffectSchema, ToolDescriptorSchema,
} from "./schemas";

// Data shapes are derived from the Schemas in schemas.ts (single source of truth); the rest are runtime-only.
export type SideEffect = typeof SideEffectSchema.Type;
export type Classification = typeof ClassificationSchema.Type;
export type ParamSpec = typeof ParamSpecSchema.Type;
export type ParamType = ParamSpec["type"];
export type ToolDescriptor = typeof ToolDescriptorSchema.Type;
export type AgentDeclaration = typeof AgentDeclarationSchema.Type;
export type Args = typeof ArgsSchema.Type;
export type Proposal = typeof ProposalSchema.Type;

export interface ToolContext { runId: string; tenant: string; idempotencyKey: string }
export type ToolImpl = (args: Args, ctx: ToolContext) => Effect.Effect<Record<string, unknown>, ToolFailed>;

export interface StepRecord { tool: string; args: Args; result: Record<string, unknown> }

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

/** `approvalTimeoutMs` is a test hook: it overrides the declared approval timeout. */
export type RunInput = typeof RunInputSchema.Type;

export interface RunResult { status: RunOutcome; output?: Record<string, unknown> }
