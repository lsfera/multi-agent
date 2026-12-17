import type { SecretStore } from "@agent-platform/arc-config"
import {
  connectionFor,
  entryIds,
  type LoadedEntry,
  loadEntry,
  mcpCatalog,
  secretSlotsOf
} from "@agent-platform/arc-mcp"
import { core } from "@agent-platform/arc-runtime"
import { Effect } from "effect"
import { BadRequest, Unavailable } from "./errors"
import type { PluginCatalog } from "./plugins"
import type { PluginInfo } from "./types"

const info = ({ entry, manifest, hash }: LoadedEntry): PluginInfo => ({
  ...("hosted" in entry ? { hosted: { url: entry.hosted.url } } : { image: entry.image }),
  id: entry.id,
  title: entry.title,
  publisher: entry.publisher,
  description: entry.description,
  license: entry.license,
  version: entry.version,
  source: entry.source.url ?? entry.source.name ?? entry.source.kind,
  hash,
  assessment: [...entry.assessment],
  secrets: [...secretSlotsOf(entry)],
  tools: manifest.tools.map((t) => ({
    name: t.name,
    description: t.description,
    sideEffect: t.sideEffect,
    ...(t.idempotency === "none" ? { atMostOnce: true } : {}),
    ...(t.fixed ? { fixed: t.fixed } : {}),
    classification: t.classification,
    capability: t.capability,
    parameters: t.parameters as PluginInfo["tools"][number]["parameters"]
  }))
})

/** Reads the catalog from git once, at startup: a bad entry stops the API. */
export const loadPluginCatalog = (root: string, secrets: SecretStore) =>
  Effect.gen(function*() {
    const ids = yield* entryIds(root).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
    const loaded = new Map<string, LoadedEntry>()
    for (const id of ids) {
      loaded.set(id, yield* loadEntry(root, id).pipe(Effect.mapError((cause) => new Unavailable({ cause }))))
    }
    const catalog: PluginCatalog = {
      list: () => [...loaded.values()].map(info),
      content: (id) => loaded.get(id)?.content,
      call: (q) =>
        Effect.scoped(Effect.gen(function*() {
          const found = loaded.get(q.serverId)
          if (!found) return yield* Effect.fail(new BadRequest({ reason: "no such server" }))
          const connection = yield* connectionFor(found, q.tenant, { url: q.url, keySecret: q.keySecret }).pipe(
            Effect.mapError((cause) => new Unavailable({ cause }))
          )
          const served = yield* mcpCatalog({
            manifest: found.manifest,
            connections: { [q.tenant]: connection },
            secrets
          }).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
          const tool = served[q.tool]
          if (!tool) return yield* Effect.fail(new BadRequest({ reason: "no such tool" }))
          // The same argument check an agent's call gets.
          yield* core.checkArgs(tool.descriptor, q.args).pipe(
            Effect.mapError((e) => new BadRequest({ reason: e.message }))
          )
          return yield* tool.impl(q.args, { runId: "try", taskId: "try", tenant: q.tenant, idempotencyKey: "try" })
            .pipe(
              Effect.mapError((cause) => new Unavailable({ cause }))
            )
        }))
    }
    return catalog
  })
