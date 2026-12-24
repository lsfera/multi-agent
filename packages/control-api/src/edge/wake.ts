import { Effect, Queue } from "effect"
import type { Approval, Run } from "../domain/types"
import type { Store } from "../store/store"

// A write that keeps an event wakes the dispatcher at once, instead of the dispatcher finding it on its next round.
// The wake is only a nudge, never the record: what is to be delivered is kept in the store (the outbox rows), so a
// nudge that is lost (a restart, another API instance wrote) costs a wait for the timer, not an event.
// See `docs/domain-events.md`.

/** Rounds are at least this far apart. */
const MIN_GAP = "250 millis"

/** A signal with room for one: any number of nudges while the dispatcher is busy make one more round. */
export class Wake {
  private constructor(private readonly queue: Queue.Queue<void>) {}
  static readonly make = Effect.map(Queue.sliding<void>(1), (q) => new Wake(q))
  private relay: (() => void) | undefined
  /** Nudges the dispatcher. Safe from anywhere: it only offers to a queue. */
  signal(): void {
    Queue.offerUnsafe(this.queue, undefined)
  }
  /** What a write does: nudges this instance's dispatcher, and tells the other instances' (`relayTo`). */
  nudge(): void {
    this.signal()
    this.relay?.()
  }
  /** Where a nudge goes besides here: the other API instances. */
  relayTo(send: () => void): void {
    this.relay = send
  }
  /** Waits for a nudge. */
  readonly next = Effect.suspend(() => Queue.take(this.queue))
}

/**
 * Runs `step` at once (what was left from before), then whenever woken, and at the latest every `fallback`: the timer
 * is what finds work a nudge did not announce. A step that fails is logged and the loop goes on. Never returns.
 */
export const dispatchOnWake = <E>(
  wake: Wake,
  fallback: "10 seconds" | "30 seconds" | "50 millis",
  step: Effect.Effect<void, E>
) => {
  const round = step.pipe(Effect.catchCause((cause) => Effect.logWarning("dispatching failed, will try again", cause)))
  return Effect.andThen(
    round,
    Effect.raceFirst(wake.next, Effect.sleep(fallback)).pipe(
      Effect.andThen(round),
      Effect.andThen(Effect.sleep(MIN_GAP)), // a burst of writes (a run reporting often) is one round, not one each
      Effect.forever
    )
  )
}

/**
 * The store, nudging `wake` after each write that took effect and may have kept an event. Not for the decision's own
 * delivery to its run: the request that decides does that itself, and a second walker would race it.
 */
export function withWake(inner: Store, wake: Wake): Store {
  const nudge = <A>(e: Effect.Effect<A, any>, took: (a: A) => boolean) =>
    Effect.tap(e, (a) => Effect.sync(() => took(a) && wake.nudge()))
  return {
    ...inner,
    insertRunIfAbsent: (r: Run) => nudge(inner.insertRunIfAbsent(r), (inserted) => inserted),
    upsertRun: (r: Run) => nudge(inner.upsertRun(r), (written) => written),
    askTurn: (r, limits) => nudge(inner.askTurn(r, limits), (answer) => answer !== "refused"),
    grantTurns: (t, max) => nudge(inner.grantTurns(t, max), (granted) => granted > 0),
    insertApprovalIfAbsent: (a: Approval) => nudge(inner.insertApprovalIfAbsent(a), (inserted) => inserted),
    decideApproval: (a: Approval) => nudge(inner.decideApproval(a), (won) => won)
  }
}
