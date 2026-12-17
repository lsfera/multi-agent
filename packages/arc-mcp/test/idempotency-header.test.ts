import { staticSecrets } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Effect, Exit, Schema } from "effect"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { ManifestSchema, mcpCatalog } from "../src"
import { INPUT_SCHEMA, serveHttp } from "./fake-server.mjs"

// A write whose key travels in a header: what the server received, not what we meant to send.

const manifestOf = (patch: Record<string, unknown> = {}) => ({
  server: { id: "fake", name: "fake", version: "1.0.0" },
  tools: [{
    name: "pay.write",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Writes",
    sideEffect: "write",
    idempotency: { header: "Idempotency-Key" },
    classification: "internal",
    capability: "pay.write",
    parameters: { query: { type: "string" } },
    result: { kind: "text" },
    ...patch
  }]
})

describe("an idempotency key sent as a header", () => {
  let server: Awaited<ReturnType<typeof serveHttp>>
  beforeAll(async () => {
    server = await serveHttp()
  })
  afterAll(() => server.close())
  beforeEach(() => void server.keys.splice(0))

  const send = (query: string, runId: string, step: number, patch: Record<string, unknown> = {}, timeoutMs = 4000) =>
    Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest: Schema.decodeUnknownSync(ManifestSchema)(manifestOf(patch)),
        connections: { acme: { transport: "http", url: server.url } },
        secrets: staticSecrets({}),
        timeoutMs
      })
      const ctx = { runId, tenant: "acme", idempotencyKey: `${runId}:${step}:pay.write` }
      return yield* Effect.exit(catalog["pay.write"]!.impl({ query }, ctx))
    })))

  it("is of the run and the payload: the same at another step, another for other words or another run", async () => {
    await send("a", "r1", 1)
    await send("a", "r1", 5)
    await send("b", "r1", 1)
    await send("a", "r2", 1)
    const [first, again, words, run] = server.keys
    expect(first).toBe(canonicalHash({ taskId: "r1", server: "fake", tool: "search", payload: { query: "a" } }))
    expect(again).toBe(first)
    expect(new Set([first, words, run]).size).toBe(3)
  })

  it("is on the first attempt and on the retry of one whose answer was lost", async () => {
    const lost = await send("slow", "r1", 1, {}, 700)
    expect(Exit.isFailure(lost)).toBe(true)
    await send("slow", "r1", 1)
    expect(server.keys).toHaveLength(2)
    expect(server.keys[0]).toMatch(/^sha256:[a-f0-9]{64}$/)
    expect(server.keys[1]).toBe(server.keys[0])
  })

  it("is not sent for a write that says nothing of a header", async () => {
    await send("a", "r1", 1, { idempotency: "none" })
    expect(server.keys).toEqual([null])
  })

  it("takes no other header name", () => {
    expect(() => Schema.decodeUnknownSync(ManifestSchema)(manifestOf({ idempotency: { header: "Authorization" } })))
      .toThrow()
  })
})
