import { Context, Effect, Layer } from "effect"
import { type BrainFailed, PeerFailed, type PolicyUnavailable, type RecordFailed, type ReportFailed } from "./errors"
import type { AgentRegistry } from "./registry"
import type {
  AmountCap,
  ApprovalRecord,
  Args,
  AuditRecord,
  ModelCall,
  Pinned,
  PolicyDecision,
  PolicyRequest,
  Proposal,
  RunEvent,
  RunEventBody,
  RunUpdate,
  StepRecord,
  ToolDescriptor
} from "./types"

// Services are Context tags. Programs ask for what they need; Layers decide what they get; the edge runs them.
export class Registry extends Context.Service<Registry, AgentRegistry>()("arc/Registry") {}

export class Policy extends Context.Service<Policy, {
  decide(req: PolicyRequest): Effect.Effect<PolicyDecision, PolicyUnavailable>
  /** The last gate inside the tool-call activity, so a workflow bug cannot bypass policy. */
  isAllowed(req: PolicyRequest, approvalGranted: boolean): Effect.Effect<boolean, PolicyUnavailable>
}>()("arc/Policy") {}

/**
 * The limits a tenant set that policy enforces at every call: for now, the largest amount one call may carry. Read
 * at each check, so a lower limit holds for runs already under way. A limit that cannot be read is a deny.
 */
export class Limits extends Context.Service<Limits, {
  amountCap(tenant: string): Effect.Effect<AmountCap, PolicyUnavailable>
}>()("arc/Limits") {}

/** A task asked of a peer, as it stands. */
export interface PeerTask {
  readonly id: string
  /** `input_required`: it asks its caller a question, which is its output. The workflow tells it to stop. */
  readonly state: "working" | "input_required" | "completed" | "failed" | "canceled" | "rejected"
  /** The other side's own word for how it stands. */
  readonly status: string
  readonly output?: Record<string, unknown> | undefined
}

/**
 * Agents elsewhere this worker may ask (docs/jobs.md). `refused`: the peer said no before starting anything, so asking
 * again is pointless and nothing happened. Any other failure leaves it unknown whether it did.
 */
export class Peers extends Context.Service<Peers, {
  describe(peer: string): {
    classification: ToolDescriptor["classification"]
    capability: string
    timeoutMs: number
  } | undefined
  send(call: {
    peer: string
    messageId: string
    task: string
    hops: number
    maxTokens?: number | undefined
  }): Effect.Effect<PeerTask, PeerFailed>
  get(peer: string, taskId: string): Effect.Effect<PeerTask, PeerFailed>
  cancel(peer: string, taskId: string): Effect.Effect<PeerTask, PeerFailed>
}>()("arc/Peers") {}

/** For a worker with none: an agent that names one is not carried out. */
const none = Effect.fail(new PeerFailed({ peer: "-", refused: true }))
export const PeersNone = Layer.succeed(Peers, {
  describe: () => undefined,
  send: () => none,
  get: () => none,
  cancel: () => none
})

export interface BrainContext {
  /** The run was started by a lead: its `task` input is an assignment. */
  assigned?: boolean | undefined
  agentId: string
  /** Whose run it is. The workflow always says; used to choose which key pays for the model. */
  tenant?: string
  jobId?: string
  input: Args
  step: number
  history: StepRecord[]
  /** When the run began (ISO 8601): the model is told the day, so it can work out periods and deadlines. */
  startedAt?: string | undefined
  /** Absent for an agent without a spec, and for runs that began before pinning. */
  pinned?: Pinned | undefined
}

/** The part that decides what to do next: a scripted function, a model call, or a framework adapter. */
export class Brain extends Context.Service<Brain, {
  next(ctx: BrainContext): Effect.Effect<unknown, BrainFailed>
}>()("arc/Brain") {}

/** Where runs, their record, audit entries and approval requests go: the control API, or memory in tests. */
export class Reporter extends Context.Service<Reporter, {
  run(u: RunUpdate): Effect.Effect<void, ReportFailed>
  /** A run's first report, which also asks for its turn: may it start now? False: it is kept as waiting. */
  turn(u: RunUpdate): Effect.Effect<boolean, ReportFailed>
  audit(e: AuditRecord): Effect.Effect<void, ReportFailed>
  approval(a: ApprovalRecord): Effect.Effect<void, ReportFailed>
  /** One entry of the run record. */
  event(e: RunEvent): Effect.Effect<void, ReportFailed>
}>()("arc/Reporter") {}

/** A brain that asks a model says here what it asked and what came back, for the run record. */
export const ModelCalls = Context.Reference<{ add(call: ModelCall): Effect.Effect<void> }>("arc/ModelCalls", {
  defaultValue: () => ({ add: () => Effect.void })
})

/**
 * Where the running activity writes the run record. Every program that records requires it: the activities supply one
 * for the run they belong to, and a program run outside a run is given `RecordNone` on purpose.
 */
export class Recorder extends Context.Service<Recorder, {
  write(e: RunEventBody): Effect.Effect<void, RecordFailed>
}>()("arc/Recorder") {}

/** Records nothing. Only for a program run outside any run, such as a test of one program. */
export const RecordNone = Layer.succeed(Recorder, { write: () => Effect.void })

/** Extra notification when an approval is requested (the HITL mock in tests). */
export class Notifier extends Context.Service<Notifier, {
  requested(a: ApprovalRecord): Effect.Effect<void>
}>()("arc/Notifier") {}
export const NotifierNone = Layer.succeed(Notifier, { requested: () => Effect.void })

/** The tenant whose keys, grants and logins this worker holds. It carries out no other tenant's run. */
export class ServedTenant extends Context.Service<ServedTenant, { readonly id: string }>()("arc/ServedTenant") {}

/** The run the running activity belongs to, as Temporal names it. Absent outside an activity of a run. */
export const CurrentRun = Context.Reference<{ readonly runId: string; readonly scheduledAt: string } | undefined>(
  "arc/CurrentRun",
  { defaultValue: () => undefined }
)

export type RuntimeServices = Registry | Policy | Limits | Brain | Reporter | Notifier | ServedTenant | Peers

export type { Proposal }
