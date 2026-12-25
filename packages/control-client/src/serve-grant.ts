import type { SecretStore } from "@agent-platform/arc-config"
import { guarded, type LoadedEntry, serveEntry } from "@agent-platform/arc-mcp"
import { Effect } from "effect"
import { connect } from "node:net"
import { fetchGrants, fetchGrantsAt } from "./bindings-client"
import { controlApiLedger } from "./ledger-client"

/** Whether something takes connections there. A server on this machine does at once, or is not there. */
const takesConnections = (url: string) =>
  Effect.callback<boolean>((resume) => {
    const { hostname, port, protocol } = new URL(url)
    const socket = connect({ host: hostname, port: Number(port) || (protocol === "https:" ? 443 : 80) })
    const say = (it: boolean) => {
      socket.destroy()
      resume(Effect.succeed(it))
    }
    socket.once("connect", () => say(true)).once("error", () => say(false)).setTimeout(1_000, () => say(false))
    return Effect.sync(() => socket.destroy())
  })

/**
 * A granted catalog server's tools, as every worker serves them: only the granted tools, writes remembered by the
 * control API, and before each call a check that the grant still stands as it was, so a revoked server is not called
 * again.
 */
export const serveGrant = (
  loaded: LoadedEntry,
  o: {
    apiUrl: string
    ingestToken: string
    tenant: string
    secrets: SecretStore
    grant: { url: string; tools: ReadonlySet<string> }
    keySecret?: string | undefined
    lazy?: boolean
    /** This worker's machine, where the tenant has several: each has the server on it, for the workers there. */
    host?: string | undefined
  }
) =>
  Effect.gen(function*() {
    const id = loaded.entry.id
    const catalog = yield* serveEntry(loaded, {
      tenant: o.tenant,
      secrets: o.secrets,
      url: o.grant.url,
      keySecret: o.keySecret,
      tools: o.grant.tools,
      ledger: controlApiLedger(o.apiUrl, o.ingestToken),
      ...(o.lazy === undefined ? {} : { lazy: o.lazy })
    })
    const allowed = guarded(catalog, (tool) =>
      fetchGrants(o.apiUrl, o.ingestToken, o.tenant).pipe(
        Effect.mapError(() => "control_api_unavailable"),
        Effect.filterOrFail(
          (grants) => grants.some((g) => g.serverId === id && g.entryHash === loaded.hash && g.tools.includes(tool)),
          () => "grant_changed"
        )
      ))
    const { host } = o
    if (host === undefined || loaded.kind === "hosted") return allowed
    // Not up on this machine and up on another: a worker there is to make the call. Where no other machine has it, or
    // nobody can say, it is made from here, and fails for what is the matter.
    const here = fetchGrantsAt(o, o.tenant, host).pipe(
      Effect.map((grants) => grants.find((g) => g.serverId === id)),
      Effect.flatMap((g) =>
        !g?.elsewhere ? Effect.succeed(true) : g.here ? takesConnections(g.url) : Effect.succeed(false)
      ),
      Effect.orElseSucceed(() => true)
    )
    return Object.fromEntries(
      Object.entries(allowed).map(([name, { descriptor, impl }]) => [name, {
        descriptor,
        impl: Object.assign((...call: Parameters<typeof impl>) => impl(...call), { here })
      }])
    )
  })
