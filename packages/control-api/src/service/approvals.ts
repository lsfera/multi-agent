import { captureContent } from "@agent-platform/arc-runtime"
import type { ApprovalId } from "@agent-platform/contracts"
import { Effect, Schedule, Schema } from "effect"
import { nowIso } from "../clock"
import { Conflict, NotFound } from "../errors"
import type { Approval, User } from "../types"
import { allowed, approvalRef, ControllerTag, filterAllowed, parse, require_, store } from "./core"

export const listApprovals = Effect.fn("api.listApprovals")((user: User, status?: Approval["status"]) =>
  Effect.flatMap(
    store((s) => s.listApprovals(user.tenant, status)),
    (list) => filterAllowed(list, (a) => allowed(user, "approvals/read", approvalRef(a)))
  )
)

const DecisionBody = Schema.Struct({ approved: Schema.Boolean, reason: Schema.optional(Schema.String) })

export const decideApproval = Effect.fn("api.decideApproval")(function*(user: User, id: ApprovalId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const approval = yield* store((s) => s.getApproval(id))
  if (!approval || approval.tenant !== user.tenant) return yield* Effect.fail(new NotFound())
  if (approval.status !== "pending") return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  const settings = yield* store((s) => s.getSettings(user.tenant))
  yield* require_(user, "approvals/decide", approvalRef(approval), {
    separation_of_duties: settings.separationOfDuties
  })
  const { approved, reason } = yield* parse(DecisionBody, body)
  if (reason) yield* captureContent({ "arc.content.approval.reason": reason })
  const decidedAt = yield* nowIso
  const decided: Approval = {
    ...approval,
    status: approved ? "approved" : "rejected",
    decidedBy: user.id,
    decidedAt,
    reason
  }
  // Two approvers racing: only the first compare-and-set wins; the other gets a conflict.
  const won = yield* store((s) => s.decideApproval(decided))
  if (!won) return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  yield* store((s) =>
    s.appendAudit({
      runId: approval.runId,
      ts: decidedAt,
      step: "approval.decided",
      outcome: `${decided.status} by ${user.id}`
    })
  )
  // The decision is recorded, so it stands: a run that cannot be told now is told by a later sweep.
  yield* deliver(decided).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("100 millis") }),
    Effect.catch((e) => Effect.logWarning(`decision ${decided.id} not delivered yet`, e))
  )
  return decided
})

/**
 * Tells a run how its approval was decided, and remembers that it was told. A signal is idempotent for the workflow
 * (the first decision wins), so a repeat is safe. A run that has ended has nothing to be told.
 */
const deliver = Effect.fn("api.deliverDecision")(function*(a: Approval) {
  const controller = yield* ControllerTag
  yield* controller.deliverApproval(a.runId, {
    approvalId: a.id,
    approved: a.status === "approved",
    approver: a.decidedBy ?? ""
  }).pipe(
    Effect.catch((e) => Effect.flatMap(controller.isOpen(a.runId), (open) => open ? Effect.fail(e) : Effect.void))
  )
  yield* store((s) => s.markDelivered(a.id))
})

/** Sends the decisions that have not reached their run. One that fails again waits for the next sweep. */
export const deliverDecisions = Effect.flatMap(
  store((s) => s.listUndelivered()),
  Effect.forEach((a) =>
    deliver(a).pipe(Effect.catch((e) => Effect.logWarning(`decision ${a.id} not delivered yet`, e)))
  )
).pipe(Effect.asVoid)
