import { staticSecrets } from "@agent-platform/arc-config"
import { tripCatalogRoot } from "@agent-platform/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { catalogRoot, connectionFor, loadEntry, mcpCatalog } from "../src"

// The public server the live demo compares prices with, as it is today: does it still match its review, and answer in
// time? Someone else runs it, so this is asked for by name (MCP_PUBLIC=on) and never blocks a merge.

describe.skipIf(process.env.MCP_PUBLIC !== "on")("Skiplagged's public server", () => {
  it("matches the reviewed manifest and answers a search", async () => {
    const day = new Date(Date.now() + 90 * 86_400_000).toISOString().slice(0, 10)
    const found = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const secrets = staticSecrets({})
      const entry = yield* loadEntry(tripCatalogRoot, "skiplagged")
      const connection = yield* connectionFor(entry, "acme", {})
      const catalog = yield* mcpCatalog({ manifest: entry.manifest, connections: { acme: connection }, secrets })
      return yield* catalog["skiplagged.searchFlights"]!.impl(
        { origin: "AKL", destination: "MEL", departureDate: day },
        { runId: "r", tenant: "acme", idempotencyKey: "r:1" }
      )
    })))
    expect(String(found["text"])).toContain("AKL")
  }, 60_000)
})

describe.skipIf(process.env.MCP_PUBLIC !== "on")("DeepWiki's public server", () => {
  it("matches the reviewed manifest and answers about a repository", async () => {
    const found = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const entry = yield* loadEntry(catalogRoot, "deepwiki")
      const connection = yield* connectionFor(entry, "acme", {})
      const catalog = yield* mcpCatalog({
        manifest: entry.manifest,
        connections: { acme: connection },
        secrets: staticSecrets({})
      })
      return yield* catalog["deepwiki.topics"]!.impl(
        { repoName: "colinhacks/zod" },
        { runId: "r", tenant: "acme", idempotencyKey: "r:1" }
      )
    })))
    expect(String(found["text"]).length).toBeGreaterThan(50)
  }, 60_000)
})
