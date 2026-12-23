import { Context, Effect, Option, Semaphore } from "effect"

/** The lock the running program holds, if any. */
const Holding = Context.Reference<string | undefined>("control-api/Holding", { defaultValue: () => undefined })

/** One at a time per key, within this process. */
export class KeyedLocks {
  private readonly held = new Map<string, { gate: Semaphore.Semaphore; users: number }>()

  /** Runs the effect only if no one holds the key at this moment; none when someone does. */
  tryWith<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<Option.Option<A>, E, R> {
    return this.enter(key, (gate) => gate.withPermitsIfAvailable(1)(Effect.provideService(effect, Holding, key)))
  }

  /**
   * Waits for its turn. Not while another lock is held: each holds one of the few there are (`maxLocks`), so holders
   * waiting for one another's would wait for ever, and only under load. It is a mistake in the code, so it fails always.
   */
  with<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.flatMap(Holding, (held) =>
      held === undefined
        ? this.enter(key, (gate) => gate.withPermits(1)(Effect.provideService(effect, Holding, key)))
        : Effect.die(new Error(`lock ${key} asked for while holding ${held}`)))
  }

  private enter<B, E, R>(
    key: string,
    use: (gate: Semaphore.Semaphore) => Effect.Effect<B, E, R>
  ): Effect.Effect<B, E, R> {
    return Effect.suspend(() => {
      const known = this.held.get(key) ?? { gate: Semaphore.makeUnsafe(1), users: 0 }
      this.held.set(key, known)
      known.users += 1
      return use(known.gate).pipe(
        Effect.ensuring(Effect.sync(() => {
          known.users -= 1
          if (known.users === 0) this.held.delete(key) // no one holds or waits: keys do not pile up
        }))
      )
    })
  }
}
