import {
  catalogRoot,
  connectionFor,
  install,
  type Installed,
  installedHere,
  loadInstalledEntry,
  mcpCatalog,
  type Networks,
  unconfined,
  uninstall
} from "@agent-platform/arc-mcp"
import { Clock, Effect, Schema, Semaphore } from "effect"
import { writeFile } from "node:fs/promises"
import { type Account, api, ApiFailed, ask } from "./api"
import { workerFor } from "./workers"

// Makes this machine have the servers its tenants were granted, and none else. Every round it reads what is wanted, looks
// at what Docker has, and puts right what differs, so it does not matter what happened in between: a server that was
// removed by hand, a machine that is new, an installer that was away. What it has it says to the control API, whole.
//
// It takes no instructions about WHAT to run from the API: an image, its arguments and its configuration come from this
// process's own catalog checkout, and only when that entry's hash is the granted one. Grants of hosted entries never reach
// it: nothing is installed for them.

const Grants = Schema.Array(Schema.Struct({
  tenant: Schema.String,
  serverId: Schema.String,
  entryHash: Schema.String,
  desired: Schema.Literals(["installed", "removed"]),
  revision: Schema.Number
}))
type Grant = typeof Grants.Type[number]
const Binding = Schema.Struct({ secret: Schema.optional(Schema.String) })

export interface DaemonOptions {
  /** This machine's name, as the workers on it say it too (HOST_NAME). */
  readonly host: string
  /** Marks what this installer starts, so that it removes nothing of another one's on the same Docker. */
  readonly owner: string
  readonly networks: Networks
  readonly database?: { readonly container: string; readonly user: string } | undefined
  readonly publish?: number | undefined
  readonly root?: string | undefined
  /** Where this process finds a server that is not at its usual address: a test, which is on no network of Docker's. */
  readonly urlOf?: ((g: { readonly tenant: string; readonly serverId: string }) => string | undefined) | undefined
}

/** What is said of a server here. */
interface State {
  readonly tenant: string
  readonly serverId: string
  readonly revision: number
  readonly phase: "installing" | "ready" | "failed"
  readonly steps: readonly string[]
  readonly detail?: string | undefined
  readonly url?: string | undefined
  readonly healthy?: boolean | undefined
}
type Key = Pick<State, "tenant" | "serverId">
const keyOf = (k: Key) => `${k.tenant}/${k.serverId}`

/** It is said again after this long, though nothing changed: a machine that says nothing for a minute counts as away. */
const SAY_AGAIN_MS = 15_000
/**
 * An install that failed is tried again, as what was in its way may be this machine's trouble only, and pass: soon at
 * first, and each time after twice as long, up to 5 minutes.
 */
export const tryAgainMs = (failures: number) => Math.min(15_000 * 2 ** (failures - 1), 5 * 60_000)
/** A server that takes a connection and answers nothing is not well. */
const ANSWERS_WITHIN = "10 seconds"

/** The installer's work for one account: a round of it, and saying what is here. */
export const installerFor = (o: DaemonOptions, a: Account) => {
  const has = new Map<string, State>()
  /** The installs that failed: of which decision, how often in a row, and when last. */
  const failures = new Map<string, { readonly revision: number; readonly times: number; readonly at: number }>()
  /** Removals that were carried out, by decision. */
  const removed = new Set<string>()
  const oneAtATime = Semaphore.makeUnsafe(1)
  let looked = false
  let said = { what: "", at: Number.NEGATIVE_INFINITY }

  /** Says what is here, when that is news or was not said for a while. Never before the first look at Docker. */
  const say = Effect.gen(function*() {
    const now = yield* Clock.currentTimeMillis
    const servers = [...has.values()]
    const what = JSON.stringify(servers)
    if (!looked || (what === said.what && now - said.at < SAY_AGAIN_MS)) return
    yield* api(a, "/hosts", { host: o.host, servers })
    said = { what, at: now }
  }).pipe(oneAtATime.withPermits(1)) // or an older word could arrive after a newer one
  /** Progress that could not be said is said with the next. */
  const put = (s: State) => Effect.andThen(Effect.sync(() => has.set(keyOf(s), s)), Effect.ignore(say))

  const load = (serverId: string) => loadInstalledEntry(o.root ?? catalogRoot, serverId)

  const isWell = (g: Grant, url: string | undefined) =>
    Effect.gen(function*() {
      const loaded = yield* load(g.serverId)
      const connection = yield* connectionFor(loaded, g.tenant, { url: url ?? o.urlOf?.(g), publish: o.publish })
      yield* Effect.scoped(
        mcpCatalog({ manifest: loaded.manifest, connections: { [g.tenant]: connection }, secrets: a.secrets })
      )
      return connection.url
    }).pipe(Effect.timeout(ANSWERS_WITHIN), Effect.orElseSucceed(() => undefined))

  /** It is there, as granted: whether it answers. */
  const check = (g: Grant) =>
    Effect.gen(function*() {
      const known = has.get(keyOf(g))
      const mine = known?.revision === g.revision && known.phase === "ready" ? known : undefined
      const url = yield* isWell(g, mine?.url)
      const { serverId, tenant } = g
      has.set(keyOf(g), {
        ...{ tenant, serverId, revision: g.revision, phase: "ready", steps: mine?.steps ?? [] },
        ...((url ?? mine?.url) === undefined ? {} : { url: url ?? mine?.url }),
        healthy: url !== undefined
      })
    })

  const installFor = (g: Grant) => {
    const { serverId, tenant, revision } = g
    const steps: string[] = []
    const state = (phase: State["phase"], more: Partial<State> = {}): State => ({
      ...{ tenant, serverId, revision, phase, steps: [...steps] },
      ...more
    })
    return Effect.gen(function*() {
      yield* put(state("installing"))
      const loaded = yield* load(serverId)
      if (loaded.hash !== g.entryHash) {
        return yield* Effect.fail(new ApiFailed({ reason: "this installer's catalog differs from what was granted" }))
      }
      const secretNames: Record<string, string> = {}
      for (const { slot } of Object.values(loaded.entry.secrets)) {
        const bound = yield* ask(a, "/bindings/resolve", Binding, { tenant, slot })
        if (!bound.secret) return yield* Effect.fail(new ApiFailed({ reason: `no secret is bound for ${slot}` }))
        secretNames[slot] = bound.secret
      }
      const url = o.urlOf?.(g)
      const done = yield* install({
        loaded,
        tenant,
        secretNames,
        secrets: a.secrets,
        networks: o.networks,
        database: o.database,
        installedFor: { owner: o.owner, revision },
        ...(o.publish ? { publish: o.publish } : {}),
        ...(url === undefined ? {} : { url }),
        onStep: (step) =>
          Effect.suspend(() => {
            steps.push(step)
            return put(state("installing"))
          })
      })
      failures.delete(keyOf(g))
      yield* put(state("ready", { url: done.connection.url, healthy: true }))
    }).pipe(
      Effect.catch((e) =>
        Effect.gen(function*() {
          const before = failures.get(keyOf(g))
          const times = before?.revision === revision ? before.times + 1 : 1
          failures.set(keyOf(g), { revision, times, at: yield* Clock.currentTimeMillis })
          yield* Effect.logWarning(`${tenant}/${serverId}: ${e.message}`)
          yield* put(state("failed", { detail: e.message }))
        })
      )
    )
  }

  const takeAway = (k: Key, revision: number) =>
    uninstall(k.serverId, k.tenant, o.owner).pipe(
      // A container of that name that is not ours: there is nothing of ours to take away.
      Effect.catchIf((e) => e.step === "inspect", (e) => Effect.logWarning(e.message)),
      Effect.andThen(Effect.sync(() => void has.delete(keyOf(k)))),
      Effect.catch((e) => {
        const { serverId, tenant } = k
        return Effect.andThen(
          Effect.logWarning(`${tenant}/${serverId}: ${e.message}`),
          put({ tenant, serverId, revision, phase: "failed", steps: [], detail: e.message })
        )
      })
    )

  /** One pass: what is here is looked at and said, then what is not wanted goes, and what is missing is installed. */
  const round = Effect.gen(function*() {
    const grants = yield* ask(a, "/grants", Grants)
    const here = (yield* installedHere).filter((s) =>
      s.owner === o.owner && (a.tenant === undefined || s.tenant === a.tenant)
    )
    const wanted = new Map(grants.filter((g) => g.desired === "installed").map((g) => [keyOf(g), g]))
    const isRight = (g: Grant, s: Installed | undefined) =>
      s !== undefined && s.up && s.revision === g.revision && s.hash === g.entryHash
    const missing: Grant[] = []
    for (const [key, g] of wanted) {
      if (isRight(g, here.find((s) => keyOf(s) === key))) yield* check(g)
      else missing.push(g)
    }
    // Neither wanted nor there, whoever took it away.
    for (const key of [...has.keys()]) {
      if (!wanted.has(key) && !here.some((h) => keyOf(h) === key)) has.delete(key)
    }
    // Granted again later, it is a new decision, which may have the old one's number.
    for (const key of [...failures.keys()]) if (!wanted.has(key)) failures.delete(key)
    looked = true
    yield* say

    for (const s of here.filter((h) => !wanted.has(keyOf(h)))) {
      yield* takeAway(s, grants.find((g) => keyOf(g) === keyOf(s))?.revision ?? s.revision)
    }
    // One that was installed by hand, or by an earlier version, has no mark: it goes by its name.
    for (const g of grants.filter((g) => g.desired === "removed" && !removed.has(`${keyOf(g)}/${g.revision}`))) {
      yield* takeAway(g, g.revision)
      if (!has.has(keyOf(g))) removed.add(`${keyOf(g)}/${g.revision}`)
    }
    yield* say

    const now = yield* Clock.currentTimeMillis
    for (const g of missing) {
      const failed = failures.get(keyOf(g))
      if (failed?.revision === g.revision && now - failed.at < tryAgainMs(failed.times)) continue
      yield* installFor(g)
    }
  })
  return { round, say, saidAt: () => said.at }
}

/** Installed before servers were confined, so with the run of the network they were put on. Said once, at the start. */
const tellUnconfined = unconfined.pipe(
  Effect.flatMap((names) =>
    names.length === 0
      ? Effect.void
      : Effect.logWarning(
        `not confined, as installed by an earlier version: ${names.join(", ")}; grant them again, or uninstall them`
      )
  ),
  Effect.catch((e) => Effect.logWarning(e.message))
)

/** What this installer left on the machine for tenants that it works for no more. */
const leaveOthers = (o: DaemonOptions, tenants: readonly string[]) =>
  Effect.gen(function*() {
    for (const s of (yield* installedHere).filter((s) => s.owner === o.owner && !tenants.includes(s.tenant))) {
      yield* Effect.logInfo(`${s.tenant}/${s.serverId}: this machine no longer works for ${s.tenant}`)
      yield* uninstall(s.serverId, s.tenant, o.owner)
    }
  })

/** For how long an account may have said nothing before the installer counts as not well. */
const WELL_MS = 60_000

/**
 * Works for every account until stopped. `tenants`: all that the machine works for, where that is known: what was
 * installed for others goes. `wellFile` is written while every account is heard (the health of the installer's container).
 * `quietMs`: after how long with nothing to do a tenant's worker on this machine is stopped (workers.ts). Unset: never.
 */
export const serve = (
  o: DaemonOptions,
  accounts: readonly Account[],
  { quietMs, tenants, wellFile }: {
    readonly tenants?: readonly string[]
    readonly wellFile?: string | undefined
    readonly quietMs?: number | undefined
  } = {}
) =>
  Effect.gen(function*() {
    /** For ever: `every` so many milliseconds, or as many as the work says. A failure is said once, not at each try. */
    const again = <A, E extends { readonly message: string }>(
      what: string,
      every: number | ((done: A | undefined) => number),
      work: Effect.Effect<A, E>
    ) => {
      let said = ""
      return work.pipe(
        Effect.tap(() => Effect.sync(() => (said = ""))),
        Effect.catch((e) =>
          Effect.suspend(() => {
            if (e.message === said) return Effect.undefined
            said = e.message
            return Effect.as(Effect.logWarning(`${what}${e.message}`), undefined)
          })
        ),
        Effect.flatMap((done) => Effect.sleep(typeof every === "number" ? every : every(done))),
        Effect.forever
      )
    }
    yield* tellUnconfined
    if (tenants) yield* leaveOthers(o, tenants).pipe(Effect.catch((e) => Effect.logWarning(e.message)))
    const installers = accounts.map((a) => ({ ...installerFor(o, a), of: a.tenant ? `${a.tenant}: ` : "" }))
    const tellWell = Effect.gen(function*() {
      const now = yield* Clock.currentTimeMillis
      if (!wellFile || !installers.every((i) => now - i.saidAt() < WELL_MS)) return
      yield* Effect.tryPromise({
        try: () => writeFile(wellFile, ""),
        catch: () => new ApiFailed({ reason: `cannot write ${wellFile}` })
      })
    })
    yield* Effect.all([
      // One account's image that takes minutes to arrive holds up neither the others nor what is said meanwhile.
      ...installers.flatMap((i) => [again(i.of, 3_000, i.round), again(i.of, 5_000, i.say)]),
      ...(quietMs === undefined ? [] : accounts).flatMap(({ tenant, ...a }) =>
        tenant === undefined || quietMs === undefined
          ? []
          : [again(`${tenant}, its worker: `, (next) => next ?? 5_000, workerFor({ quietMs }, { ...a, tenant }).round)]
      ),
      again("", 5_000, tellWell)
    ], { concurrency: "unbounded", discard: true })
  })
