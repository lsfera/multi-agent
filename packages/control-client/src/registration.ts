import { Clock, Effect } from "effect"

/** Milliseconds that only ever go forward: for how long something has been so, whatever is done to the machine's clock. */
export const elapsedMs = Effect.map(Clock.monotonicTimeNanos, (ns) => Number(ns / 1_000_000n))

/**
 * Keeps a worker's agent registered: retries until the control API is reachable, then repeats, because an API with an
 * in-memory store forgets agents when it restarts. Unchanged registrations are no-ops on the server. Never fails:
 * a worker keeps serving runs while the console is down. Fork it into the worker's scope.
 */
export const keepAgentRegistered = (
  /** `servedForMs`: how long this worker has served what it announces, by which the API tells the newest version. */
  register: (signal: AbortSignal, servedForMs: number) => Promise<{ readonly current: boolean }>,
  options: {
    readonly retryMs?: number
    readonly refreshMs?: number
    /** Told after each try whether the control API took it: a readiness probe reports it. */
    readonly report?: (registered: boolean) => void
    /** Since when this version is served, in `elapsedMs`. Left out: since now. */
    readonly since?: number
  } = {}
): Effect.Effect<never> =>
  Effect.gen(function*() {
    const { refreshMs = 15_000, report = () => {}, retryMs = 2_000 } = options
    const since = options.since ?? (yield* elapsedMs)
    let failing = false
    let current = true
    while (true) {
      const servedForMs = Math.max(0, (yield* elapsedMs) - since)
      const ok = yield* Effect.tryPromise({
        try: (signal) => register(signal, servedForMs),
        catch: (cause) => String(cause)
      }).pipe(
        Effect.tap((answer) => {
          if (answer.current === current) return Effect.void
          current = answer.current
          return Effect.logInfo(
            current ? "this worker's version of an agent counts" : "another worker has a newer version of an agent"
          )
        }),
        Effect.as(true),
        // Log the first failure of a streak only: a stopped control API must not flood the worker's log.
        Effect.catch((reason) => Effect.as(failing ? Effect.void : Effect.logWarning(`${reason}; retrying`), false))
      )
      failing = !ok
      report(ok)
      yield* Effect.sleep(ok ? refreshMs : retryMs)
    }
  })
