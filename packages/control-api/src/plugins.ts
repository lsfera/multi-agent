import type { Effect } from "effect"
import type { BadRequest, Unavailable } from "./errors"
import type { PluginInfo } from "./types"

/** The catalog as the API needs it. The adapter over arc-mcp is plugins-mcp.ts; tests supply their own. */
export interface PluginCatalog {
  list(): readonly PluginInfo[]
  /** Calls one read tool of an installed server, for an administrator trying it out. */
  call(q: {
    serverId: string
    url: string
    tenant: string
    tool: string
    args: Record<string, string | number | boolean>
  }): Effect.Effect<Record<string, unknown>, BadRequest | Unavailable>
}

export const noPlugins: PluginCatalog = {
  list: () => [],
  call: () => {
    throw new Error("no catalog")
  }
}
