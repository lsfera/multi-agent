import { Effect } from "effect"
import type { Hono } from "hono"
import type { RunController } from "../domain/controller"
import type { Store } from "../store/store"

// Liveness and readiness (docs/production-plan.md, Part 3).
//   /livez   the process answers: nothing else is asked, so a slow database never gets an instance restarted.
//   /readyz  this instance may be sent traffic: not draining, the database answers, Temporal answers. 503 otherwise,
//            with which check failed (names only: no address, no error text).
// Neither needs a sign-in: they say nothing about any tenant.

/** How long a check may take before it counts as failed: a probe is answered, not waited on. */
const CHECK_TIMEOUT = "2 seconds"
/** How long an answer is kept, so a flood of probes costs the database one query a second. */
const CACHE_MS = 1_000

export interface Health {
  /** Stops being ready: a stopping instance asks to be sent nothing new, then closes what it holds. */
  drain(): void
  readonly draining: boolean
  /** Aborted by `drain`: for what waits on behalf of a caller and must not hold up the end. */
  readonly stopping: AbortSignal
  ready(): Promise<{ ready: boolean; checks: { store: boolean; temporal: boolean; serving: boolean } }>
  /** Mounts /livez and /readyz. */
  mount(app: Hono<any>): void
}

export const createHealth = (deps: { store: Pick<Store, "ping">; controller: Pick<RunController, "ping"> }): Health => {
  const stopping = new AbortController()
  // A probe is unauthenticated and costs a query and a call: one runs at a time, and its answer serves the next second.
  let last: { at: number; result: Promise<{ store: boolean; temporal: boolean }> } | undefined
  const answers = (check: Effect.Effect<void, unknown>) =>
    Effect.runPromise(
      check.pipe(Effect.timeout(CHECK_TIMEOUT), Effect.as(true), Effect.catch(() => Effect.succeed(false)))
    )
  const checked = () => {
    if (!last || Date.now() - last.at > CACHE_MS) {
      last = {
        at: Date.now(),
        result: Promise.all([answers(deps.store.ping()), answers(deps.controller.ping())]).then((
          [store, temporal]
        ) => ({
          store,
          temporal
        }))
      }
    }
    return last.result
  }
  const ready = async () => {
    const { store, temporal } = await checked()
    const serving = !stopping.signal.aborted
    return { ready: serving && store && temporal, checks: { store, temporal, serving } }
  }
  return {
    drain: () => stopping.abort(),
    get draining() {
      return stopping.signal.aborted
    },
    stopping: stopping.signal,
    ready,
    mount: (app) => {
      app.get("/livez", (c) => c.json({ ok: true }))
      app.get("/readyz", async (c) => {
        const r = await ready()
        return c.json(r, r.ready ? 200 : 503)
      })
    }
  }
}
