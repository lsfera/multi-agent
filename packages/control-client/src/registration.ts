import { Effect } from "effect"

/**
 * Keeps a worker's agent registered: retries until the control API is reachable, then repeats, because an API with an
 * in-memory store forgets agents when it restarts. Unchanged registrations are no-ops on the server. Never fails:
 * a worker keeps serving runs while the console is down. Fork it into the worker's scope.
 */
export const keepAgentRegistered = (
  register: (signal: AbortSignal) => Promise<void>,
  interval: { readonly retryMs: number; readonly refreshMs: number } = { retryMs: 2_000, refreshMs: 15_000 },
  /** Told after each try whether the control API took it: a readiness probe reports it. */
  report: (registered: boolean) => void = () => {}
): Effect.Effect<never> =>
  Effect.gen(function*() {
    let failing = false
    while (true) {
      const ok = yield* Effect.tryPromise({ try: register, catch: (cause) => String(cause) }).pipe(
        Effect.as(true),
        // Log the first failure of a streak only: a stopped control API must not flood the worker's log.
        Effect.catch((reason) => Effect.as(failing ? Effect.void : Effect.logWarning(`${reason}; retrying`), false))
      )
      failing = !ok
      report(ok)
      yield* Effect.sleep(ok ? interval.refreshMs : interval.retryMs)
    }
  })
