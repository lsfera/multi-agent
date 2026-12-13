import { Context, Effect, Layer } from "effect"
import type { BrainFailed, PolicyUnavailable, ReportFailed } from "./errors"
import type { AgentRegistry } from "./registry"
import type {
  ApprovalRecord,
  Args,
  AuditRecord,
  Pinned,
  PolicyDecision,
  PolicyRequest,
  Proposal,
  RunUpdate,
  StepRecord
} from "./types"

// Services are Context tags. Programs ask for what they need; Layers decide what they get; the edge runs them.
export class Registry extends Context.Service<Registry, AgentRegistry>()("arc/Registry") {}

export class Policy extends Context.Service<Policy, {
  decide(req: PolicyRequest): Effect.Effect<PolicyDecision, PolicyUnavailable>
  /** The last gate inside the tool-call activity, so a workflow bug cannot bypass policy. */
  isAllowed(req: PolicyRequest, approvalGranted: boolean): Effect.Effect<boolean, PolicyUnavailable>
}>()("arc/Policy") {}

export interface BrainContext {
  agentId: string
  /** Whose run it is. The workflow always says; used to choose which key pays for the model. */
  tenant?: string
  jobId?: string
  input: Args
  step: number
  history: StepRecord[]
  /** Absent for an agent without a spec, and for runs that began before pinning. */
  pinned?: Pinned | undefined
}

/** The part that decides what to do next: a scripted function, a model call, or a framework adapter. */
export class Brain extends Context.Service<Brain, {
  next(ctx: BrainContext): Effect.Effect<unknown, BrainFailed>
}>()("arc/Brain") {}

/** Where runs, audit entries and approval requests go: the control API, or memory in tests. */
export class Reporter extends Context.Service<Reporter, {
  run(u: RunUpdate): Effect.Effect<void, ReportFailed>
  audit(e: AuditRecord): Effect.Effect<void, ReportFailed>
  approval(a: ApprovalRecord): Effect.Effect<void, ReportFailed>
}>()("arc/Reporter") {}

/** Extra notification when an approval is requested (the HITL mock in tests). */
export class Notifier extends Context.Service<Notifier, {
  requested(a: ApprovalRecord): Effect.Effect<void>
}>()("arc/Notifier") {}
export const NotifierNone = Layer.succeed(Notifier, { requested: () => Effect.void })

export type RuntimeServices = Registry | Policy | Brain | Reporter | Notifier

export type { Proposal }
