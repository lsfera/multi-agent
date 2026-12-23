import { captureContent } from "@agent-platform/arc-runtime"
import type { ApprovalId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { nowIso } from "../domain/clock"
import { Conflict, NotFound } from "../domain/errors"
import type { Approval, User } from "../domain/types"
import type { ApprovalStore, AuditStore, ConfigStore, RunStore } from "../store/store"
import { allowed, approvalRef, ControllerTag, filterAllowed, parse, require_, store } from "./core"

/** A question nobody can answer any more: its run has ended (it was killed, failed or finished meanwhile). */
const unanswerable = (a: Approval) =>
  a.status !== "pending"
    ? Effect.succeed(false)
    : Effect.map(
      store((s: RunStore) => s.getRun(a.runId)),
      (run) =>
        run !== undefined && (run.status === "succeeded" || run.status === "failed" || run.status === "cancelled")
    )

export const listApprovals = Effect.fn("api.listApprovals")(function*(user: User, status?: Approval["status"]) {
  const list = yield* store((s: ApprovalStore) => s.listApprovals(user.tenant, status))
  // The inbox holds what a person can still decide.
  const open = yield* Effect.filter(list, (a) => Effect.map(unanswerable(a), (gone) => !gone), {
    concurrency: 10
  })
  return yield* filterAllowed(open, (a) => allowed(user, "approvals/read", approvalRef(a)))
})

const DecisionBody = Schema.Struct({ approved: Schema.Boolean, reason: Schema.optional(Schema.String) })

export const decideApproval = Effect.fn("api.decideApproval")(function*(user: User, id: ApprovalId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const approval = yield* store((s: ApprovalStore) => s.getApproval(id))
  if (!approval || approval.tenant !== user.tenant) return yield* Effect.fail(new NotFound())
  // An approval that names another tenant's run, or a run no one reported, is nobody's to decide.
  const run = yield* store((s: RunStore) => s.getRun(approval.runId))
  if (run?.tenant !== approval.tenant) return yield* Effect.fail(new NotFound())
  if (approval.status !== "pending") return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  const settings = yield* store((s: ConfigStore) => s.getSettings(user.tenant))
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
  const won = yield* store((s: ApprovalStore) => s.decideApproval(decided))
  if (!won) return yield* Effect.fail(new Conflict({ reason: "already decided" }))
  yield* audited(decided)
  // The decision is recorded, so it stands: a run that cannot be told now is told by a later sweep. One short try
  // here, so that a Temporal that is down does not hold the person's request.
  const told = yield* deliver(decided).pipe(
    Effect.timeout("3 seconds"),
    Effect.catch((e) => Effect.as(Effect.logWarning(`decision ${decided.id} not delivered yet`, e), "later" as const))
  )
  if (told === "ended") {
    return yield* Effect.fail(new Conflict({ reason: "the run has already ended, so nothing was done" }))
  }
  return decided
})

/** The audit says who decided before the run can act on it. Written once, whoever gets there first. */
const audited = Effect.fn("api.auditDecision")(function*(a: Approval) {
  const entry = {
    runId: a.runId,
    ts: a.decidedAt ?? "",
    step: "approval.decided",
    outcome: `${a.status} by ${a.decidedBy ?? ""}`
  }
  yield* store((s: AuditStore) => s.appendAuditOnce(entry))
})

/**
 * Tells a run how its approval was decided, and remembers that it was told. A signal is idempotent for the workflow
 * (the first decision wins), so a repeat is safe. A run that has ended has nothing to be told, which the audit says.
 */
const deliver = Effect.fn("api.deliverDecision")(function*(a: Approval) {
  yield* audited(a)
  const controller = yield* ControllerTag
  const told = yield* controller.deliverApproval(a.runId, {
    approvalId: a.id,
    approved: a.status === "approved",
    approver: a.decidedBy ?? "",
    tenant: a.tenant // a run takes only its own tenant's decisions
  }).pipe(
    Effect.as("told" as const),
    Effect.catch((e) =>
      Effect.flatMap(
        controller.isOpen(a.runId, a.tenant),
        (open) => open ? Effect.fail(e) : Effect.succeed("ended" as const)
      )
    )
  )
  if (told === "ended") {
    // The decision's own time and its id, so that the same decision told twice is one entry and another is its own.
    const ts = a.decidedAt ?? (yield* nowIso)
    yield* store((s: AuditStore) =>
      s.appendAuditOnce({
        runId: a.runId,
        ts,
        step: "approval.undelivered",
        outcome: `${a.id}: the run had already ended`
      })
    )
  }
  yield* store((s: ApprovalStore) => s.markDelivered(a.id))
  return told
})

/** Sends the decisions that have not reached their run. One that fails again waits for the next sweep. */
export const deliverDecisions = Effect.flatMap(
  store((s: ApprovalStore) => s.listUndelivered()),
  Effect.forEach((a) =>
    deliver(a).pipe(
      Effect.timeout("10 seconds"),
      Effect.catch((e) => Effect.logWarning(`decision ${a.id} not delivered yet`, e))
    ), { concurrency: 10 })
).pipe(Effect.asVoid)
