import type { CatalogContent } from "@agent-platform/arc-mcp"
import type { Effect } from "effect"
import type { BadRequest, Unavailable } from "../domain/errors"
import type { PluginInfo } from "../domain/types"

/** The catalog as the API needs it. The adapter over arc-mcp is plugins-mcp.ts; tests supply their own. */
export interface PluginCatalog {
  list(): readonly PluginInfo[]
  /** Everything a review of the entry covers, as hashed: kept as the version a release reads. */
  content(id: string): CatalogContent | undefined
  /** Calls one read tool of an installed or hosted server, for an administrator trying it out. */
  call(q: {
    serverId: string
    url: string
    tenant: string
    tool: string
    args: Record<string, string | number | boolean>
    /** A hosted server's key: the secret name bound to its slot for the tenant. */
    keySecret?: string | undefined
  }): Effect.Effect<Record<string, unknown>, BadRequest | Unavailable>
}

export const noPlugins: PluginCatalog = {
  list: () => [],
  content: () => undefined,
  call: () => {
    throw new Error("no catalog")
  }
}
