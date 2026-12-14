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
  const controller = yield* ControllerTag
  // The decision is recorded; delivery to the run is retried so a brief outage does not strand it.
  // A signal is idempotent for the workflow (first decision wins), so a repeat is safe.
  yield* controller.deliverApproval(approval.runId, { approvalId: approval.id, approved, approver: user.id }).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("100 millis") })
  )
  return decided
})
