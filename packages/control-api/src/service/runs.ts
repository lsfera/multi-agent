import { runTrace } from "@agent-platform/arc-runtime"
import type { RunId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../authz"
import { nowIso } from "../clock"
import { Conflict, NotFound } from "../errors"
import { ENDED_STATUSES } from "../store"
import type { AuditEntry, Run, RunDetail, RunEvent, User } from "../types"
import { allowed, approvalRef, ControllerTag, filterAllowed, MAX_MESSAGE, parse, require_, store } from "./core"

export const runRef = (r: Run): ResourceRef => ({ type: "Run", id: r.id, tenant: r.tenant, requester: r.requester })

/** A run in another tenant looks like a run that does not exist. */
export const ownRun = (user: User, id: RunId) =>
  Effect.flatMap(
    store((s) => s.getRun(id)),
    (run) => run && run.tenant === user.tenant ? Effect.succeed(run) : Effect.fail(new NotFound())
  )

export const listRuns = Effect.fn("api.listRuns")((user: User) =>
  Effect.flatMap(
    store((s) => s.listRuns(user.tenant)),
    (runs) => filterAllowed(runs, (r) => allowed(user, "runs/read", runRef(r)))
  )
)

/**
 * The step of the question a conversation is waiting on: the last thing said, when the agent said it. A question already
 * answered is not waiting, even before the run says it has moved on.
 */
const questionOf = (run: Run, events: readonly RunEvent[]) => {
  if (run.status !== "waiting_input") return undefined
  const last = events.filter((e): e is Extract<RunEvent, { kind: "message" }> => e.kind === "message").at(-1)
  return last?.from === "agent" ? last.step : undefined
}

export const getRun = Effect.fn("api.getRun")(function*(user: User, id: RunId, traceUi?: string) {
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/read", runRef(run))
  // Independent reads and checks, made together.
  const { events, settings, asked, audit, canKill, canReply, canKeepTest } = yield* Effect.all(
    {
      events: store((s) => s.listRunEvents(run.id)),
      settings: store((s) => s.getSettings(user.tenant)),
      asked: store((s) => s.listRunApprovals(run.id)),
      audit: store((s) => s.listAudit(run.id)),
      canKill: allowed(user, "runs/kill", runRef(run)),
      canReply: allowed(user, "runs/reply", runRef(run)),
      // Only a run that ended in a way a test can check (an answer, or a trial at a write) can be kept as one.
      canKeepTest: run.parent === undefined && (run.outcome === "succeeded" || run.outcome === "would_write")
        ? allowed(user, "tests/write", { type: "Definition", id: run.agentId, tenant: run.tenant })
        : Effect.succeed(false)
    },
    { concurrency: "unbounded" }
  )
  const approvals = yield* Effect.forEach(asked, (a) =>
    a.status !== "pending" ? Effect.succeed(a) : Effect.map(
      allowed(user, "approvals/decide", approvalRef(a), { separation_of_duties: settings.separationOfDuties }),
      (canDecide) => ({ ...a, canDecide })
    ), { concurrency: "unbounded" })
  const question = questionOf(run, events)
  const traceId = runTrace(run.id).traceId
  return {
    run,
    audit,
    events,
    approvals,
    canKill,
    // Nor a run that handed out tasks: what was done is in its members' runs.
    ...(canKeepTest && !events.some((e) => e.kind === "delegation") ? { canKeepTest } : {}),
    ...(canReply ? { reply: question === undefined ? {} : { question } } : {}),
    trace: { id: traceId, ...(traceUi ? { url: `${traceUi.replace(/\/+$/, "")}/trace/${traceId}` } : {}) }
  } satisfies RunDetail
})

const MessageBody = Schema.Struct({
  text: Schema.NonEmptyString.check(Schema.isMaxLength(MAX_MESSAGE)),
  /** Which question this answers, so a second send or a stale page answers no other. */
  question: Schema.Number
})

/** A person's answer in a conversation they started. */
export const sendMessage = Effect.fn("api.sendMessage")(function*(user: User, id: RunId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  const { text, question } = yield* parse(MessageBody, body)
  const events = yield* store((s) => s.listRunEvents(run.id))
  if (questionOf(run, events) !== question) {
    return yield* Effect.fail(new Conflict({ reason: "the agent is not waiting for this answer" }))
  }
  const controller = yield* ControllerTag
  yield* controller.deliverMessage(run.id, { step: question, text, by: user.id })
  return { ok: true }
})

/** Ends a conversation: the run is stopped, whatever it was doing. */
export const endConversation = Effect.fn("api.endConversation")(function*(user: User, id: RunId) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  const controller = yield* ControllerTag
  yield* controller.kill(run.id)
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: `ended by ${user.id}` }
  yield* store((s) => s.appendAudit(entry))
  return { ok: true }
})

/**
 * Closes the runs whose workflow has ended without the console being told: they would be "running" for good, and keep
 * their place under a hook's limit. What such a run did is not known, so it is for a person to look at. A report that
 * arrives meanwhile wins, since an ended run is never written over.
 */
export const reconcileRuns = Effect.gen(function*() {
  const controller = yield* ControllerTag
  const close = Effect.fn("api.closeLostRun")(function*(run: Run) {
    if (yield* controller.isOpen(run.id)) return
    // Read again: its last report may have arrived while Temporal was asked.
    const now = yield* store((s) => s.getRun(run.id))
    if (!now || ENDED_STATUSES.includes(now.status)) return
    const ts = yield* nowIso
    // Both or, short of the store failing between them, neither: a time limit does not cut them apart.
    yield* Effect.uninterruptible(Effect.gen(function*() {
      const written = yield* store((s) =>
        s.upsertRun({
          ...now,
          status: "failed",
          outcome: "escalated",
          summary: { ...now.summary, outcome: "escalated" }
        })
      )
      if (!written) return
      yield* store((s) =>
        s.appendAudit({ runId: run.id, ts, step: "run.lost", outcome: "its workflow had ended without saying how" })
      )
    }))
  })
  yield* Effect.forEach(
    yield* store((s) => s.listUnendedRuns()),
    (run) =>
      close(run).pipe(
        Effect.timeout("10 seconds"),
        Effect.catch((e) => Effect.logWarning(`run ${run.id} could not be checked`, e))
      ),
    { concurrency: 10, discard: true }
  )
})

export const killRun = Effect.fn("api.killRun")(function*(user: User, id: RunId) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/kill", runRef(run))
  const controller = yield* ControllerTag
  yield* controller.kill(run.id)
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: `requested by ${user.id}` }
  yield* store((s) => s.appendAudit(entry))
  return { ok: true }
})
