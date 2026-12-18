import { secretsProvider } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-llm"
import { catalogRoot, entryIds, loadEntry, mergeCatalogs, serveEntry } from "@agent-platform/arc-mcp"
import { fetchBinding, fetchGrants, serveGrant } from "@agent-platform/control-client"
import { Effect } from "effect"

const without = (catalog: ToolCatalog, names: ReadonlySet<string>): ToolCatalog =>
  Object.fromEntries(Object.entries(catalog).filter(([name]) => !names.has(name)))

/**
 * The stand-ins with MCP servers on top. `MCP_CATALOG=<id>` uses one installed by hand (MCP_URL overrides where it is).
 * `MCP_CATALOG=granted` uses what the tenant's administrator granted in the console: any tool a catalog server offers
 * then comes from a granted server or from nowhere, never silently from a stand-in.
 *
 * `versions`: the entry hash of each granted server, by id. A release holds the version of every catalog server its
 * agent reads, so the worker registers the ones it serves, as the generic worker does. A server installed by hand is
 * not granted, so it is in no release.
 */
export const withMcpTools = (
  builtIn: ToolCatalog,
  o: {
    mode: string
    tenant: string
    url?: string | undefined
    apiUrl: string
    ingestToken: string
    /** The catalog folder: `mcp-catalog/` unless a test gives its own. */
    root?: string
  }
) =>
  Effect.gen(function*() {
    const secrets = yield* secretsProvider()
    const root = o.root ?? catalogRoot
    if (o.mode !== "granted") {
      const loaded = yield* loadEntry(root, o.mode)
      // By hand, a hosted server's key is the name its entry suggests.
      const keySecret = loaded.kind === "hosted" ? loaded.entry.hosted.key?.defaultName : undefined
      const served = yield* serveEntry(loaded, { tenant: o.tenant, secrets, url: o.url, keySecret })
      return {
        catalog: yield* mergeCatalogs(without(builtIn, new Set(Object.keys(served))), served),
        versions: new Map<string, { hash: string; tools: ReadonlySet<string> }>()
      }
    }
    const entries = yield* Effect.forEach(yield* entryIds(root), (id) => loadEntry(root, id))
    let catalog = without(builtIn, new Set(entries.flatMap((e) => e.manifest.tools.map((t) => t.name))))
    const versions = new Map<string, { hash: string; tools: ReadonlySet<string> }>()
    for (const grant of yield* fetchGrants(o.apiUrl, o.ingestToken, o.tenant)) {
      const loaded = entries.find((e) => e.entry.id === grant.serverId && e.hash === grant.entryHash)
      if (!loaded) {
        yield* Effect.logWarning(`granted ${grant.serverId} differs from this worker's catalog: not used`)
        continue
      }
      // A hosted server's key: the secret name the tenant bound to its slot.
      const slot = loaded.kind === "hosted" ? loaded.entry.hosted.key?.slot : undefined
      const keySecret = slot ? yield* fetchBinding(o.apiUrl, o.ingestToken, { tenant: o.tenant, slot }) : undefined
      if (slot && !keySecret) {
        yield* Effect.logWarning(`granted ${grant.serverId} has no key bound to ${slot}: not used`)
        continue
      }
      const served = yield* serveGrant(loaded, {
        apiUrl: o.apiUrl,
        ingestToken: o.ingestToken,
        tenant: o.tenant,
        secrets,
        grant: { url: grant.url, tools: new Set(grant.tools) },
        keySecret
      })
      catalog = yield* mergeCatalogs(catalog, served)
      versions.set(grant.serverId, { hash: grant.entryHash, tools: new Set(Object.keys(served)) })
    }
    return { catalog, versions }
  })
