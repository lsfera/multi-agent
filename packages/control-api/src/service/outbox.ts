import { Effect } from "effect"
import type { DomainEvent } from "../domain/events"
import type { OutboxStore } from "../store/store"
import { store } from "./core"

/**
 * Whoever wants to know what happened. Delivery is at least once and in order per sweep: a handler keeps the ids it
 * has met (`event.id`), since it may meet one again (another handler failed on it, or the API stopped before it was
 * marked). [Unverified for several API instances: two sweeps may deliver the same event.]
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

/**
 * Hands each event not yet delivered to every handler, and marks it delivered when all of them took it. One that a
 * handler failed on is counted and tried again at the next sweep, until the limit, then left (and logged) for a person.
 * Returns how many were delivered.
 */
export const deliverEvents = (
  handlers: ReadonlyArray<EventHandler>,
  limit = 100
) =>
  Effect.gen(function*() {
    const pending = yield* store((s: OutboxStore) => s.pendingEvents(limit))
    let delivered = 0
    for (const { event } of pending) {
      const failed = yield* Effect.forEach(
        handlers,
        (h) =>
          Effect.suspend(() => h.handle(event)).pipe(
            Effect.timeout("10 seconds"),
            Effect.as(undefined),
            Effect.catchCause((cause) =>
              Effect.logWarning(`handler ${h.name} failed on ${event.id}`, cause).pipe(Effect.as(h.name))
            )
          )
      ).pipe(Effect.map((names) => names.filter((n) => n !== undefined)))
      if (failed.length === 0) {
        yield* store((s: OutboxStore) => s.eventDelivered(event.id))
        delivered += 1
      } else {
        yield* store((s: OutboxStore) => s.eventFailed(event.id))
      }
    }
    return delivered
  })
