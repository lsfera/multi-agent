import { Effect, type Scope, SynchronizedRef } from "effect"

/** One connection, opened on first use and opened again after it failed or hung up. */
export interface ConnectionCell<C, E> {
  /** The open connection, or a new one. */
  readonly get: Effect.Effect<C, E>
  /** Closes `failed` if it is still the current one. A replacement that other calls use stays open. */
  readonly drop: (failed: C) => Effect.Effect<void>
}

/**
 * Changed one call at a time: a call that finds no connection opens it while the others wait.
 * `open` is given a callback for the client's hang-up event; it runs no effect, so the SDK can call it.
 * The current connection is closed with the scope.
 */
export const connectionCell = <C extends object, E>(options: {
  readonly open: (hungUp: (connection: C) => void) => Effect.Effect<C, E>
  readonly close: (connection: C) => Effect.Effect<void>
}): Effect.Effect<ConnectionCell<C, E>, never, Scope.Scope> =>
  Effect.gen(function*() {
    const current = yield* SynchronizedRef.make<C | undefined>(undefined)
    // Connections that hung up: `get` opens a new one instead.
    const closed = new WeakSet<C>()
    const open = options.open((c) => {
      closed.add(c)
    })
    const get = SynchronizedRef.modifyEffect(
      current,
      (c) =>
        c && !closed.has(c)
          ? Effect.succeed([c, c] as const)
          : Effect.map(open, (o) => [o, o] as const)
    )
    const drop = (failed: C) =>
      SynchronizedRef.modifyEffect(
        current,
        (c) =>
          c === failed
            ? Effect.as(options.close(failed), [undefined, undefined] as const)
            : Effect.succeed([undefined, c] as const)
      )
    yield* Effect.addFinalizer(() =>
      SynchronizedRef.modifyEffect(
        current,
        (c) => Effect.as(c ? options.close(c) : Effect.void, [undefined, undefined] as const)
      )
    )
    return { get, drop }
  })
