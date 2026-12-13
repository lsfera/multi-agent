import { secretsProvider } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-llm"
import {
  catalogRoot,
  connectionFor,
  loadEntry,
  mcpCatalog,
  McpSetupError,
  mergeCatalogs
} from "@agent-platform/arc-mcp"
import { fetchGrants } from "@agent-platform/control-api"
import { Effect } from "effect"
import { readdir } from "node:fs/promises"

const without = (catalog: ToolCatalog, names: ReadonlySet<string>): ToolCatalog =>
  Object.fromEntries(Object.entries(catalog).filter(([name]) => !names.has(name)))

/**
 * The stand-ins with MCP servers on top. `MCP_CATALOG=<id>` uses one installed by hand (MCP_URL overrides where it is).
 * `MCP_CATALOG=granted` uses what the tenant's administrator granted in the console: any tool a catalog server offers
 * then comes from a granted server or from nowhere, never silently from a stand-in.
 */
export const withMcpTools = (
  builtIn: ToolCatalog,
  o: { mode: string; tenant: string; url?: string | undefined; apiUrl: string; ingestToken: string }
) =>
  Effect.gen(function*() {
    const secrets = yield* secretsProvider()
    if (o.mode !== "granted") {
      const loaded = yield* loadEntry(catalogRoot, o.mode)
      const connection = o.url ? { transport: "http" as const, url: o.url } : connectionFor(loaded, o.tenant)
      const served = yield* mcpCatalog({
        manifest: loaded.manifest,
        connections: { [o.tenant]: connection },
        secrets
      })
      return yield* mergeCatalogs(without(builtIn, new Set(Object.keys(served))), served)
    }
    const ids = yield* Effect.tryPromise({
      try: () => readdir(catalogRoot),
      catch: () => new McpSetupError({ server: "catalog", reason: "cannot read the catalog" })
    })
    const entries = yield* Effect.forEach(ids, (id) => loadEntry(catalogRoot, id))
    let catalog = without(builtIn, new Set(entries.flatMap((e) => e.manifest.tools.map((t) => t.name))))
    for (const grant of yield* fetchGrants(o.apiUrl, o.ingestToken, o.tenant)) {
      const loaded = entries.find((e) => e.entry.id === grant.serverId && e.hash === grant.entryHash)
      if (!loaded) {
        yield* Effect.logWarning(`granted ${grant.serverId} differs from this worker's catalog: not used`)
        continue
      }
      const manifest = { ...loaded.manifest, tools: loaded.manifest.tools.filter((t) => grant.tools.includes(t.name)) }
      const served = yield* mcpCatalog({
        manifest,
        connections: { [o.tenant]: { transport: "http", url: grant.url } },
        secrets
      })
      catalog = yield* mergeCatalogs(catalog, served)
    }
    return catalog
  })
