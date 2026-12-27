import { Effect, Metric } from "effect"
import { nowIso } from "../domain/clock"
import { type DomainEvent, MAX_DELIVERY_ATTEMPTS } from "../domain/events"
import type { OutboxStore } from "../store/store"
import { store } from "./core"

/**
 * Whoever wants to know what happened. Delivery is at least once: a handler that took an event is not sent it again
 * (the store remembers who took it), but one that took it just before the API stopped may be, so it keeps the ids it
 * has met (`event.id`).
 */
export interface EventHandler {
  readonly name: string
  handle(event: DomainEvent): Effect.Effect<void, unknown>
}

/** The first handler: what happened, in the log, with ids only. */
export const logHandler: EventHandler = {
  name: "log",
  handle: (e) => Effect.logInfo("domain event", { kind: e._tag, id: e.id, tenant: e.tenant })
}

/** Events of one subject (the run an approval belongs to counts as its run) go in order. */
const subjectOf = (e: DomainEvent) => `${e.tenant}/${e.runId}`

/** How long a delivered event is kept. */
const KEEP_DELIVERED_MS = 7 * 24 * 3600_000

/**
 * Hands each event not yet delivered to the handlers that have not taken it, and marks it delivered when all have. A
 * handler that fails is counted against the event and tried again after a wait that grows with the failures so far
 * (`waitAfter`), so a nudge does not hammer a handler that is down; at the limit the event is parked: logged as an error,
 * counted, and tried again only now and then. Parked events come after the others, and once one of them fails the rest
 * wait for the next round, so that they never hold new events up for long. Events of one run stay in order: the store
 * holds a run's later events behind one that waits or is parked, and after one fails in a round the rest of that run
 * wait for the next. Returns how many were delivered.
 */
export const deliverEvents = (handlers: ReadonlyArray<EventHandler>, limit = 100) =>
  Effect.gen(function*() {
    const pending = yield* store((s: OutboxStore) => s.pendingEvents(limit))
    const waiting = new Set<string>()
    let delivered = 0
    for (const { event, parked, takenBy } of pending) {
      if (waiting.has(subjectOf(event))) continue
      const todo = handlers.filter((h) => !takenBy.includes(h.name))
      const failed: string[] = []
      for (const h of todo) {
        const ok = yield* Effect.suspend(() => h.handle(event)).pipe(
          Effect.timeout("10 seconds"),
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning(`handler ${h.name} failed on ${event.id}`, cause).pipe(Effect.as(false))
          )
        )
        if (ok) yield* store((s: OutboxStore) => s.eventTaken(event.id, h.name))
        else failed.push(h.name)
      }
      if (failed.length === 0) {
        yield* store((s: OutboxStore) => s.eventDelivered(event.id))
        delivered += 1
      } else {
        waiting.add(subjectOf(event))
        const attempts = yield* store((s: OutboxStore) => s.eventFailed(event.id))
        if (parked) break // the others that are parked come after it, and nothing else does
        if (attempts >= MAX_DELIVERY_ATTEMPTS) {
          yield* Effect.logError(
            `event ${event.id} of ${event.tenant} is parked: ${failed.join(", ")} failed on it ${attempts} times`
          )
        }
      }
    }
    return delivered
  })

const parkedEvents = Metric.gauge("agent_platform.events.parked", {
  description: "Events that a handler failed on too often, and that are tried only now and then"
})

/** Measures how many events are parked: nobody is told of one otherwise, but by a line in the log. */
export const measureEvents = store((s: OutboxStore) => s.countParkedEvents()).pipe(
  Effect.flatMap((n) => Metric.update(parkedEvents, n))
)

/** Removes what was delivered a week ago. From a timer, not each round: a round is often. Returns how many. */
export const pruneDeliveredEvents = Effect.gen(function*() {
  const now = yield* Effect.map(nowIso, (iso) => Date.parse(iso))
  return yield* store((s: OutboxStore) => s.pruneEvents(new Date(now - KEEP_DELIVERED_MS).toISOString()))
})
