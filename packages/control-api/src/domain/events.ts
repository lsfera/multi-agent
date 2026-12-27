import { ApprovalIdSchema, type RunId, RunIdSchema, type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { isEnded } from "./run"
import type { Approval, Run } from "./types"

// What happened, as the platform says it to whoever wants to know. Facts about a write that took effect, kept with
// the write (the outbox) and delivered at least once. Ids, statuses and amounts only: never a run's content (that is
// the run record's, for whoever may read the run). `id` is derived from what happened, so the same fact kept twice is
// one event, and a handler keeps its own record of the ids it has met.

const Common = { id: Schema.String, tenant: TenantIdSchema }

export const RunStarted = Schema.TaggedStruct("RunStarted", {
  ...Common,
  runId: RunIdSchema,
  agentId: Schema.String,
  requester: Schema.String,
  trial: Schema.Boolean
})
export const RunEnded = Schema.TaggedStruct("RunEnded", {
  ...Common,
  runId: RunIdSchema,
  status: Schema.Literals(["succeeded", "failed", "cancelled"]),
  outcome: Schema.optional(Schema.String)
})
/** A run that waited for its turn has it: its tenant or its job had as many runs at work as it may. */
export const TurnGranted = Schema.TaggedStruct("TurnGranted", { ...Common, runId: RunIdSchema })
export const ApprovalRequested = Schema.TaggedStruct("ApprovalRequested", {
  ...Common,
  approvalId: ApprovalIdSchema,
  runId: RunIdSchema,
  tool: Schema.optional(Schema.String),
  amount: Schema.Number
})
export const ApprovalDecided = Schema.TaggedStruct("ApprovalDecided", {
  ...Common,
  approvalId: ApprovalIdSchema,
  runId: RunIdSchema,
  decision: Schema.Literals(["approved", "rejected"]),
  decidedBy: Schema.optional(Schema.String)
})

export const DomainEventSchema = Schema.Union([RunStarted, TurnGranted, RunEnded, ApprovalRequested, ApprovalDecided])
export type DomainEvent = typeof DomainEventSchema.Type

/** An event as kept: its place in the order, and when it was kept. */
export interface StoredEvent {
  readonly seq: number
  readonly at: string
  readonly event: DomainEvent
  /** The handlers that have taken it already (by name), so a retry goes only to the others. */
  readonly takenBy: ReadonlyArray<string>
  /** Failed `MAX_DELIVERY_ATTEMPTS` times or more, and offered now for one more try. */
  readonly parked: boolean
}

/** After its n-th failure an event waits n times this before it is offered again: a handler that is down is not hammered. */
export const RETRY_STEP_MS = 10_000

/** How many times a handler may fail on an event before the event is parked: said in the log, and counted for an alarm. */
export const MAX_DELIVERY_ATTEMPTS = 8

/**
 * How long a parked event waits before each further try. What parked it may be over with nobody to say so: Temporal is
 * back, or this API knows a kind of event that the one before it, in an upgrade, did not.
 */
export const PARKED_RETRY_MS = 10 * 60_000

/** How long an event waits after its n-th failure. */
export const waitAfter = (failures: number) =>
  failures >= MAX_DELIVERY_ATTEMPTS ? PARKED_RETRY_MS : failures * RETRY_STEP_MS

export const runStarted = (r: Run): DomainEvent => ({
  _tag: "RunStarted",
  id: `run-started:${r.id}`,
  tenant: r.tenant,
  runId: r.id,
  agentId: r.agentId,
  requester: r.requester,
  trial: r.trial === true
})

export const turnGranted = (tenant: TenantId, runId: RunId): DomainEvent => ({
  _tag: "TurnGranted",
  id: `turn-granted:${runId}`,
  tenant,
  runId
})

const runEnded = (r: Run & { status: "succeeded" | "failed" | "cancelled" }): DomainEvent => ({
  _tag: "RunEnded",
  id: `run-ended:${r.id}`,
  tenant: r.tenant,
  runId: r.id,
  status: r.status,
  ...(r.outcome === undefined ? {} : { outcome: r.outcome })
})

/**
 * What a report that was written says happened: the run began (first time it is known) and/or ended (it was going and
 * now is not). `known` is the run as it was, `after` as it is now. The one place that decides it, for every adapter.
 */
export const eventsOfReport = (known: Pick<Run, "status"> | undefined, after: Run): DomainEvent[] => [
  ...(known === undefined ? [runStarted(after)] : []),
  ...(isEnded(after.status) && (known === undefined || !isEnded(known.status))
    ? [runEnded(after as Run & { status: "succeeded" | "failed" | "cancelled" })]
    : [])
]

export const approvalRequested = (a: Approval): DomainEvent => ({
  _tag: "ApprovalRequested",
  id: `approval-requested:${a.id}`,
  tenant: a.tenant,
  approvalId: a.id,
  runId: a.runId,
  ...(a.tool === undefined ? {} : { tool: a.tool }),
  amount: a.amount
})

/** What a new approval says: that it was asked for, and, if it comes already decided, that it was decided. */
export const eventsOfNewApproval = (a: Approval): DomainEvent[] => [
  approvalRequested(a),
  ...(a.status === "pending" ? [] : [approvalDecided({ ...a, status: a.status })])
]

export const approvalDecided = (a: Approval & { status: "approved" | "rejected" }): DomainEvent => ({
  _tag: "ApprovalDecided",
  id: `approval-decided:${a.id}`,
  tenant: a.tenant,
  approvalId: a.id,
  runId: a.runId,
  decision: a.status,
  ...(a.decidedBy === undefined ? {} : { decidedBy: a.decidedBy })
})
