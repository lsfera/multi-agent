import { dockerCli } from "@agent-platform/arc-mcp"
import { Clock, Effect, Schema } from "effect"
import { type Account, ApiFailed, ask } from "./api"

// A tenant's worker on this machine runs while there is something for it to do. It takes some 240 MB with nothing to do
// and one starts in about a second, so it is stopped after some quiet minutes and started again when the control API says
// that there is work, or that something it reads was changed: it is the worker that registers an agent as it is then.
// The container is release.sh's (deploy/hosts/worker.yml), which makes it and replaces it. Here it is only stopped and
// started. What is not known changes nothing: a worker stays as it is while the API or Docker does not answer.

const Work = Schema.Struct({ atWork: Schema.Boolean })
const Sources = Schema.Struct({ version: Schema.String })
/** `settled`: every agent it should serve is served and registered (apps/worker, health.ts). */
const Health = Schema.Struct({ settled: Schema.Boolean })
const Container = Schema.fromJsonString(
  Schema.Struct({ Status: Schema.String, StartedAt: Schema.String, FinishedAt: Schema.String })
)

/** How long a run waits at most until the worker that sleeps is started for it. */
const ASLEEP_MS = 2_000
const AWAKE_MS = 10_000
/** What the worker reads is asked for this often: a change is not as urgent as a run. */
const SOURCES_MS = 10_000
/** What was seen of the container counts for this long, as every look starts a program. */
const SEEN_MS = 60_000
/** One that ended just now may be about to be replaced by release.sh, which removes it next. */
const JUST_ENDED_MS = 3_000

/** The name that Compose gives it. */
export const workerName = (tenant: string) => `worker-${tenant}-worker-1`

export interface WorkerOptions {
  /** For how long there must have been nothing to do. */
  readonly quietMs: number
  /** Where the worker says how it is. Unset: by its name, on the network it shares with the installer. */
  readonly healthUrl?: ((tenant: string) => string) | undefined
}

/** The worker of one account's tenant. `round` looks after it once, and says after how long to do so again. */
export const workerFor = (o: WorkerOptions, a: Account & { readonly tenant: string }) => {
  const { tenant } = a
  const name = workerName(tenant)
  /** What the worker read last. None: not known since this installer started, so the worker is started once. */
  let sources: string | undefined
  let askedSourcesAt = Number.NEGATIVE_INFINITY
  /** It has to run once more to take up a change. */
  let changed = false
  let neededAt = Number.NEGATIVE_INFINITY
  let seen: { readonly up: boolean; readonly at: number; readonly startedAt: number } | undefined

  const docker = (step: string, ...args: string[]) => dockerCli({ step, args })
  const look = Effect.gen(function*() {
    const said = yield* docker("inspect", "inspect", "--type", "container", "--format", "{{json .State}}", name).pipe(
      Effect.catchIf((e) => /no such/i.test(e.reason), () => Effect.undefined)
    )
    if (said === undefined) return undefined
    const { FinishedAt, StartedAt, Status } = yield* Schema.decodeUnknownEffect(Container)(said).pipe(
      Effect.mapError(() => new ApiFailed({ reason: "Docker does not say how the worker is" }))
    )
    return { status: Status, startedAt: Date.parse(StartedAt), finishedAt: Date.parse(FinishedAt) }
  })

  /** Whether nothing is lost when it stops. One that does not answer is not stopped. */
  const isSettled = Effect.tryPromise(async (signal) => {
    const res = await fetch(o.healthUrl?.(tenant) ?? `http://${name}:8090/readyz`, { signal })
    return await res.json() as unknown
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Health)),
    Effect.map((h) => h.settled),
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => false)
  )

  const round = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const { atWork } = yield* ask(a, `/worker/work?tenant=${tenant}`, Work)
    if (now - askedSourcesAt >= SOURCES_MS) {
      const { version } = yield* ask(a, `/worker/sources?tenant=${tenant}`, Sources)
      askedSourcesAt = now
      changed ||= version !== sources
      sources = version
    }
    const wanted = atWork || changed
    if (wanted) neededAt = now
    const wait = () => seen?.up === false ? ASLEEP_MS : AWAKE_MS
    const isQuiet = (startedAt: number) => now - Math.max(neededAt, startedAt) >= o.quietMs

    const isRight = seen !== undefined && now - seen.at < SEEN_MS &&
      (seen.up ? wanted || !isQuiet(seen.startedAt) : !wanted)
    if (isRight && !changed) return wait()
    const is = yield* look
    if (is === undefined) {
      seen = undefined // release.sh has not made it yet
      return wait()
    }
    seen = { up: is.status !== "exited", at: now, startedAt: is.startedAt }
    if (seen.up) {
      if (wanted) changed = false // it takes it up by itself
      else if (is.status === "running" && isQuiet(is.startedAt) && (yield* isSettled)) {
        yield* Effect.logInfo(`${tenant}: nothing to do, so its worker stops`)
        yield* docker("stop the worker", "stop", name)
        seen = { ...seen, up: false }
      }
      return wait()
    }
    if (wanted && now - is.finishedAt >= JUST_ENDED_MS) {
      yield* Effect.logInfo(
        `${tenant}: its worker starts, as ${atWork ? "there is work" : "what it reads may have changed"}`
      )
      yield* docker("start the worker", "start", name)
      changed = false
      seen = { up: true, at: now, startedAt: now }
    }
    return wait()
  })
  return { round }
}
