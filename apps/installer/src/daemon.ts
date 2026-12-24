import type { SecretStore } from "@agent-platform/arc-config"
import {
  catalogRoot,
  connectionFor,
  install,
  loadInstalledEntry,
  mcpCatalog,
  type Networks,
  unconfined,
  uninstall
} from "@agent-platform/arc-mcp"
import { Data, Effect, Schema } from "effect"

// Turns grants into running servers. It takes no instructions about WHAT to run from the API: an image, its arguments and
// its configuration come from this process's own catalog checkout, and only when that entry's hash is the granted one.
// Grants of hosted entries never reach it: nothing is installed for them.

export class ApiFailed extends Data.TaggedError("ApiFailed")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const Grants = Schema.Array(Schema.Struct({
  tenant: Schema.String,
  serverId: Schema.String,
  entryHash: Schema.String,
  desired: Schema.Literals(["installed", "removed"]),
  revision: Schema.Number,
  phase: Schema.Literals(["pending", "installing", "ready", "failed"]),
  steps: Schema.Array(Schema.String),
  url: Schema.optional(Schema.String),
  healthy: Schema.optional(Schema.Boolean)
}))
type Grant = typeof Grants.Type[number]
const Binding = Schema.Struct({ secret: Schema.optional(Schema.String) })

export interface DaemonOptions {
  apiUrl: string
  token: string
  secrets: SecretStore
  networks: Networks
  database: { container: string; user: string }
  publish?: number
  root?: string
}

const api = (o: DaemonOptions, path: string, body?: unknown) =>
  Effect.tryPromise({
    try: async (signal) => {
      const res = await fetch(`${o.apiUrl}/installer${path}`, {
        signal,
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "x-installer-token": o.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
      if (!res.ok) throw new Error(`control api returned ${res.status}`)
      return await res.json() as unknown
    },
    catch: (e) => new ApiFailed({ reason: e instanceof Error ? e.message : "control api unreachable" })
  }).pipe(
    // An API that takes calls and answers none is as good as one that is down: the next round asks again.
    Effect.timeout("10 seconds"),
    Effect.catchTag("TimeoutError", () => Effect.fail(new ApiFailed({ reason: "the control api did not answer" })))
  )

const unexpected = () => new ApiFailed({ reason: "unexpected answer from the control api" })

const report = (o: DaemonOptions, g: Grant, patch: Record<string, unknown>) =>
  api(o, "/status", { tenant: g.tenant, serverId: g.serverId, revision: g.revision, ...patch })

const installGrant = (o: DaemonOptions, g: Grant) => {
  const steps: string[] = []
  return Effect.gen(function*() {
    yield* report(o, g, { phase: "installing", steps })
    const loaded = yield* loadInstalledEntry(o.root ?? catalogRoot, g.serverId)
    if (loaded.hash !== g.entryHash) {
      return yield* Effect.fail(new ApiFailed({ reason: "this installer's catalog differs from what was granted" }))
    }
    const secretNames: Record<string, string> = {}
    for (const { slot } of Object.values(loaded.entry.secrets)) {
      const raw = yield* api(o, "/bindings/resolve", { tenant: g.tenant, slot })
      const bound = yield* Schema.decodeUnknownEffect(Binding)(raw).pipe(Effect.mapError(unexpected))
      if (!bound.secret) return yield* Effect.fail(new ApiFailed({ reason: `no secret is bound for ${slot}` }))
      secretNames[slot] = bound.secret
    }
    const done = yield* install({
      loaded,
      tenant: g.tenant,
      secretNames,
      secrets: o.secrets,
      networks: o.networks,
      database: o.database,
      ...(o.publish ? { publish: o.publish } : {}),
      onStep: (step) =>
        Effect.suspend(() => {
          steps.push(step)
          return report(o, g, { phase: "installing", steps }).pipe(Effect.ignore)
        })
    })
    const url = done.connection.transport === "http" ? done.connection.url : undefined
    yield* report(o, g, { phase: "ready", steps, url, healthy: true })
  }).pipe(
    Effect.catch((e) => report(o, g, { phase: "failed", steps, detail: e.message }).pipe(Effect.asVoid))
  )
}

const checkHealth = (o: DaemonOptions, g: Grant) =>
  Effect.gen(function*() {
    const loaded = yield* loadInstalledEntry(o.root ?? catalogRoot, g.serverId)
    const connection = yield* connectionFor(loaded, g.tenant, { url: g.url, publish: o.publish })
    const healthy = yield* Effect.scoped(
      mcpCatalog({ manifest: loaded.manifest, connections: { [g.tenant]: connection }, secrets: o.secrets })
    ).pipe(Effect.as(true), Effect.orElseSucceed(() => false))
    if (healthy !== g.healthy) yield* report(o, g, { phase: "ready", steps: g.steps, healthy })
  })

const remove = (o: DaemonOptions, g: Grant) =>
  uninstall(g.serverId, g.tenant).pipe(
    Effect.flatMap(() => report(o, g, { phase: "removed", steps: [] })),
    Effect.catch((e) => report(o, g, { phase: "failed", steps: [], detail: e.message }))
  )

/** One pass over the grants. A failed install stays failed until the administrator grants again. */
export const tick = (o: DaemonOptions) =>
  Effect.gen(function*() {
    const raw = yield* api(o, "/grants")
    const grants = yield* Schema.decodeUnknownEffect(Grants)(raw).pipe(Effect.mapError(unexpected))
    for (const g of grants) {
      const todo = g.phase === "failed"
        ? Effect.void
        : g.desired === "removed"
        ? remove(o, g)
        : g.phase === "ready"
        ? checkHealth(o, g)
        : installGrant(o, g)
      // One grant's trouble must not stop the others.
      yield* Effect.asVoid(todo).pipe(
        Effect.catch((e) => Effect.logWarning(`${g.tenant}/${g.serverId}: ${e.message}`))
      )
    }
  })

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

const rounds = (o: DaemonOptions) =>
  tick(o).pipe(
    Effect.catch((e) => Effect.logWarning(e.message)),
    Effect.andThen(Effect.sleep("3 seconds")),
    Effect.forever
  )

export const serve = (o: DaemonOptions) => Effect.andThen(tellUnconfined, rounds(o))
