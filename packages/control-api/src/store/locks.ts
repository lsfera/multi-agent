import { Effect, Semaphore } from "effect"

/** One at a time per key, within this process. */
export class KeyedLocks {
  private readonly held = new Map<string, { gate: Semaphore.Semaphore; users: number }>()

  with<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const known = this.held.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 }
      this.held.set(key, known)
      known.users += 1
      return known.gate.withPermits(1)(effect).pipe(
        Effect.ensuring(Effect.sync(() => {
          known.users -= 1
          if (known.users === 0) this.held.delete(key) // no one holds or waits: keys do not pile up
        }))
      )
    })
  }
}
