import { Effect, Semaphore } from "effect"

/** One at a time per key, within this process. */
export class KeyedLocks {
  private readonly held = new Map<string, Semaphore.Semaphore>()

  with<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.suspend(() => {
      const known = this.held.get(key) ?? Semaphore.makeUnsafe(1)
      this.held.set(key, known)
      return known.withPermits(1)(effect)
    })
  }
}
