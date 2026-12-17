import type { SecretStore } from "@agent-platform/arc-config"
import { guarded, type LoadedEntry, serveEntry } from "@agent-platform/arc-mcp"
import { Effect } from "effect"
import { fetchGrants } from "./bindings-client"
import { controlApiLedger } from "./ledger-client"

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
    return guarded(catalog, (tool) =>
      fetchGrants(o.apiUrl, o.ingestToken, o.tenant).pipe(
        Effect.mapError(() => "control_api_unavailable"),
        Effect.filterOrFail(
          (grants) => grants.some((g) => g.serverId === id && g.entryHash === loaded.hash && g.tools.includes(tool)),
          () => "grant_changed"
        )
      ))
  })
