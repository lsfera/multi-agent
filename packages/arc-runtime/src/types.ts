// Everything a use case declares or implements; the runtime supplies the rest.

import type { Effect } from "effect"
import type { ToolFailed } from "./errors"
import type {
  AgentDeclarationSchema,
  ArgsSchema,
  ClassificationSchema,
  ParamSpecSchema,
  ProposalSchema,
  RunInputSchema,
  SideEffectSchema,
  ToolDescriptorSchema
} from "./schemas"

// Data shapes are derived from the Schemas in schemas.ts (single source of truth); the rest are runtime-only.
export type SideEffect = typeof SideEffectSchema.Type
export type Classification = typeof ClassificationSchema.Type
export type ParamSpec = typeof ParamSpecSchema.Type
export type ParamType = ParamSpec["type"]
export type ToolDescriptor = typeof ToolDescriptorSchema.Type
export type AgentDeclaration = typeof AgentDeclarationSchema.Type
export type Args = typeof ArgsSchema.Type
export type Proposal = typeof ProposalSchema.Type

export interface ToolContext {
  runId: string
  /** The run the task started as: a member's lead, else the run itself. What a write is done once within. */
  taskId?: string | undefined
  tenant: string
  idempotencyKey: string
  /** The job the run was started from, when it was: credentials bound to it (or its team) apply. */
  jobId?: string | undefined
}
export interface ToolImpl {
  (args: Args, ctx: ToolContext): Effect.Effect<Record<string, unknown>, ToolFailed>
  /**
   * Whether the call can be made from this worker, when that is not a matter of course: a tool server runs on every worker
   * host, for the workers there, and may be down on this one alone. Asked before anything is done or recorded.
   */
  readonly here?: Effect.Effect<boolean>
}

/** The tools a connector offers: each is a descriptor and its implementation. Connectors and agent specs meet here. */
export type ToolCatalog = Readonly<Record<string, { descriptor: ToolDescriptor; impl: ToolImpl }>>

/** One step the brain has taken: either `result` (the tool ran) or `error` (nothing usable came of it). */
export interface StepRecord {
  tool?: string | undefined
  args: Args
  note?: string | undefined
  result?: Record<string, unknown>
  error?: string
}

export type PolicyDecision = "allow" | "deny" | "require_approval"

export interface PolicyRequest {
  agent: AgentDeclaration
  tool: ToolDescriptor
  descriptorHash: string
  /** Whole units, rounded up, so a fraction above a limit never passes it. */
  amount: number
  /** The tenant's limit on `amount`: when capped, no call above it, whatever approval it has. */
  amountCap: AmountCap
  budgetRemainingPct: number
  /** 1 for a run a person or a schedule started, 2 for a member's run. */
  depth?: number | undefined
}

/**
 * A tenant's limit on what one call may move. A tenant admin may turn it off (`capped: false`); the number is kept
 * either way, so turning it back on restores it. Both are always given, so policy never has to guess.
 */
export interface AmountCap {
  readonly capped: boolean
  readonly cap: number
}

// Wire shapes live in @agent-platform/contracts (shared with the control API); type-only, so the workflow stays Effect-free.
export type {
  ApprovalRecord,
  AuditRecord,
  ModelCall,
  RunEvent,
  RunOutcome,
  RunStatus,
  RunUpdate
} from "@agent-platform/contracts"
import type { RunEvent, RunOutcome } from "@agent-platform/contracts"

/** A run record entry as a program writes it: the recorder adds where and when. */
export type RunEventBody<E = RunEvent> = E extends unknown ? Omit<E, "id" | "runId" | "ts" | "attempt"> : never

/** `approvalTimeoutMs` is a test hook: it overrides the declared approval timeout. */
export type RunInput = typeof RunInputSchema.Type

/** What a run is held to: the versions of its agent and of the APIs it reads, as they were when it started. */
export interface Pinned {
  spec: string
  integrations?: Readonly<Record<string, string>> | undefined
}

export interface RunResult {
  status: RunOutcome
  output?: Record<string, unknown>
  /** Model tokens spent, told to the lead of a member's run so they count against its budget. */
  tokens?: number
}
