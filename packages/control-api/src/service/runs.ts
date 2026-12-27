import { runTrace } from "@agent-platform/arc-runtime"
import type { RunId } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import type { RunController } from "../domain/controller"
import { BadRequest, Conflict, NotFound, type Unavailable } from "../domain/errors"
import { aboutOf, isEnded } from "../domain/run"
import type { AuditEntry, ListedRun, Run, RunDetail, RunEvent, User } from "../domain/types"
import {
  type ApprovalStore,
  type AuditStore,
  type ConfigStore,
  newestFirst,
  type RunsPage,
  type RunStore
} from "../store/store"
import { allowed, approvalRef, ControllerTag, filterAllowed, MAX_MESSAGE, parse, require_, store } from "./core"

export const runRef = (r: Run): ResourceRef => ({ type: "Run", id: r.id, tenant: r.tenant, requester: r.requester })

/** A run in another tenant looks like a run that does not exist. */
export const ownRun = (user: User, id: RunId) =>
  Effect.flatMap(
    store((s: RunStore) => s.getRun(id)),
    (run) => run && run.tenant === user.tenant ? Effect.succeed(run) : Effect.fail(new NotFound())
  )

/** Runs in one answer unless the caller asks for fewer or more, and the most a caller may ask for. */
export const RUNS_PAGE = 200
export const RUNS_PAGE_MAX = 1000
/** Rows read for one answer, whatever the caller may see of them: a person who may read few runs gets a short page. */
const RUNS_SCANNED_MAX = 20_000

/** `limit` and `before` as the caller wrote them. Anything else is refused, never taken as another number. */
export const runsPageOf = (
  query: { limit?: string | undefined; before?: string | undefined }
): Effect.Effect<RunsPage, BadRequest> => {
  const { limit: asked, before } = query
  if (asked !== undefined && !/^\d+$/.test(asked)) {
    return Effect.fail(new BadRequest({ reason: `limit is a whole number from 1 to ${RUNS_PAGE_MAX}` }))
  }
  const limit = asked === undefined ? RUNS_PAGE : Number(asked)
  if (limit < 1 || limit > RUNS_PAGE_MAX) {
    return Effect.fail(new BadRequest({ reason: `limit is a whole number from 1 to ${RUNS_PAGE_MAX}` }))
  }
  if (before === undefined) return Effect.succeed<RunsPage>({ limit })
  const at = before.indexOf("|")
  const startedAt = before.slice(0, at)
  const id = before.slice(at + 1)
  if (at < 1 || id === "" || Number.isNaN(Date.parse(startedAt))) {
    return Effect.fail(new BadRequest({ reason: "before is the startedAt and the id of a run, joined by |" }))
  }
  return Effect.succeed<RunsPage>({ limit, before: { startedAt: new Date(startedAt).toISOString(), id } })
}

/** Every run still going that this person may read, newest first: what an approval waits on, whatever its age. */
export const listOpenRuns = Effect.fn("api.listOpenRuns")(function*(user: User) {
  const going = yield* store((s: RunStore) => s.listUnendedRuns(user.tenant))
  const readable = yield* filterAllowed(going, (r) => allowed(user, "runs/read", runRef(r)))
  return [...readable].sort(newestFirst)
})

/**
 * The newest runs this person may read, one page of them. The store pages by what exists; what a person may read is
 * decided per run, so more is read until the page is full or nothing is left (or too much was read for one answer).
 */
export const listRuns = Effect.fn("api.listRuns")(function*(user: User, page: RunsPage = { limit: RUNS_PAGE }) {
  const found: Run[] = []
  const batchSize = Math.min(page.limit * 2, 500)
  let before = page.before
  let scanned = 0
  while (found.length < page.limit && scanned < RUNS_SCANNED_MAX) {
    const batch = yield* store((s: RunStore) => s.listRuns(user.tenant, { limit: batchSize, before }))
    scanned += batch.length
    const readable = yield* filterAllowed(batch, (r) => allowed(user, "runs/read", runRef(r)))
    found.push(...readable.slice(0, page.limit - found.length))
    const last = batch.at(-1)
    if (last === undefined || batch.length < batchSize) break
    before = { startedAt: last.startedAt, id: last.id }
  }
  // From the record, which whoever may read the run may read.
  const inputs = yield* store((s: RunStore) => s.listRunInputs(found.map((r) => r.id)))
  return found.map((run): ListedRun => {
    const about = aboutOf(inputs.get(run.id) ?? {})
    return about === undefined ? run : { ...run, about }
  })
})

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
      events: store((s: RunStore) => s.listRunEvents(run.id)),
      settings: store((s: ConfigStore) => s.getSettings(user.tenant)),
      asked: store((s: ApprovalStore) => s.listRunApprovals(run.id)),
      audit: store((s: AuditStore) => s.listAudit(run.id)),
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

const hasEnded = new Conflict({ reason: "this run has ended" })

/**
 * Sends a run a signal. A run whose workflow is over takes none, which is an answer and not a failure, whether or not its
 * last report has arrived. Any other failure stands, as the run may still be going.
 */
const signalled = (run: Run, send: (controller: RunController) => Effect.Effect<void, Unavailable>) =>
  Effect.flatMap(ControllerTag, (controller) =>
    send(controller).pipe(
      Effect.catch((e) =>
        Effect.flatMap(controller.isOpen(run.id, run.tenant), (open) => Effect.fail(open ? e : hasEnded))
      )
    ))

/**
 * Stops a run. Temporal says whether there is anything to stop, not the run's record: that can say "ended" of a workflow
 * still going (reset, or closed here as lost). `asked` is audited before the run can act on it, so that a run that ends
 * of a kill whose answer was lost still says who asked.
 */
export const stopRun = Effect.fn("api.stopRun")(function*(run: Run, asked: string) {
  const controller = yield* ControllerTag
  if (!(yield* controller.isOpen(run.id, run.tenant))) return yield* Effect.fail(hasEnded)
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: asked }
  yield* store((s: AuditStore) => s.appendAudit(entry))
  yield* signalled(run, (c) => c.kill(run.id, run.tenant))
})

/** A person's answer in a conversation they started. */
export const sendMessage = Effect.fn("api.sendMessage")(function*(user: User, id: RunId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  const { text, question } = yield* parse(MessageBody, body)
  const events = yield* store((s: RunStore) => s.listRunEvents(run.id))
  if (questionOf(run, events) !== question) {
    return yield* Effect.fail(new Conflict({ reason: "the agent is not waiting for this answer" }))
  }
  yield* signalled(run, (c) => c.deliverMessage(run.id, run.tenant, { step: question, text, by: user.id }))
  return { ok: true }
})

/** Ends a conversation: the run is stopped, whatever it was doing. */
export const endConversation = Effect.fn("api.endConversation")(function*(user: User, id: RunId) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/reply", runRef(run))
  yield* stopRun(run, `ended by ${user.id}`)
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
    if (yield* controller.isOpen(run.id, run.tenant)) return
    // Read again: its last report may have arrived while Temporal was asked.
    const now = yield* store((s: RunStore) => s.getRun(run.id))
    if (!now || isEnded(now.status)) return
    const ts = yield* nowIso
    // Both or, short of the store failing between them, neither: a time limit does not cut them apart.
    yield* Effect.uninterruptible(Effect.gen(function*() {
      const written = yield* store((s: RunStore) =>
        s.upsertRun({
          ...now,
          status: "failed",
          outcome: "escalated",
          summary: { ...now.summary, outcome: "escalated" }
        })
      )
      if (!written) return
      yield* store((s: AuditStore) =>
        s.appendAudit({ runId: run.id, ts, step: "run.lost", outcome: "its workflow had ended without saying how" })
      )
    }))
  })
  yield* Effect.forEach(
    yield* store((s: RunStore) => s.listUnendedRuns()),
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
  yield* stopRun(run, `requested by ${user.id}`)
  return { ok: true }
})
