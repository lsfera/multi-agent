import type { SecretStore } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-runtime"
import { ToolFailed } from "@agent-platform/arc-runtime"
import { Effect } from "effect"
import { mcpCatalog, type WriteLedger } from "./catalog"
import type { LoadedEntry } from "./entry"
import { connectionFor } from "./install"

// The one way a catalog entry becomes a tenant's tools. Whoever serves an entry goes through here, so the connection,
// the checks against the manifest and the limits of a call are the same everywhere.

/** One entry's tools for one tenant, for as long as the scope lives. `tools` narrows them; without it, all. */
export const serveEntry = (
  loaded: LoadedEntry,
  o: {
    tenant: string
    secrets: SecretStore
    /** Where an installed server is, when not at its usual address. */
    url?: string | undefined
    /** The secret name bound to a hosted server's key slot. */
    keySecret?: string | undefined
    tools?: ReadonlySet<string> | undefined
    ledger?: WriteLedger | undefined
    lazy?: boolean
  }
) =>
  Effect.gen(function*() {
    const { tools } = o
    return yield* mcpCatalog({
      manifest: tools
        ? { ...loaded.manifest, tools: loaded.manifest.tools.filter((t) => tools.has(t.name)) }
        : loaded.manifest,
      connections: { [o.tenant]: yield* connectionFor(loaded, o.tenant, { url: o.url, keySecret: o.keySecret }) },
      secrets: o.secrets,
      ...(o.ledger ? { ledger: o.ledger } : {}),
      ...(o.lazy === undefined ? {} : { lazy: o.lazy })
    })
  })

/** Asks before every call whether the tool may still be used. A refusal is its short code, and nothing is sent. */
export const guarded = (
  catalog: ToolCatalog,
  stillAllowed: (tool: string) => Effect.Effect<unknown, string>
): ToolCatalog =>
  Object.fromEntries(
    Object.entries(catalog).map(([name, entry]) => [name, {
      descriptor: entry.descriptor,
      impl: (args, ctx) =>
        stillAllowed(name).pipe(
          Effect.mapError((cause) => new ToolFailed({ tool: name, cause })),
          Effect.andThen(entry.impl(args, ctx))
        )
    }])
  )
