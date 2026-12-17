import { staticSecrets } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Effect, Exit, Schema } from "effect"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { ManifestSchema, mcpCatalog } from "../src"
import { INPUT_SCHEMA, serveHttp } from "./fake-server.mjs"

// What a reviewer sets in the manifest: arguments of every call, and more time for a slow read.

const tool = {
  name: "kb.search",
  remoteName: "search",
  inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
  description: "Searches",
  sideEffect: "read",
  classification: "internal",
  capability: "kb.read",
  parameters: {},
  fixed: { query: "reviewed" },
  result: { kind: "text" }
}
const manifestOf = (patch: Record<string, unknown>) => ({
  server: { id: "fake", name: "fake", version: "1.0.0" },
  tools: [{ ...tool, ...patch }]
})

describe("fixed arguments and slow reads", () => {
  let server: Awaited<ReturnType<typeof serveHttp>>
  beforeAll(async () => {
    server = await serveHttp()
  })
  afterAll(() => server.close())

  const run = (patch: Record<string, unknown>, args: Record<string, string> = {}) =>
    Effect.runPromiseExit(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest: Schema.decodeUnknownSync(ManifestSchema)(manifestOf(patch)),
        connections: { acme: { transport: "http", url: server.url } },
        secrets: staticSecrets({})
      })
      const found = yield* catalog["kb.search"]!.impl(args, { runId: "r", tenant: "acme", idempotencyKey: "r:1" })
      return { text: String(found["text"]), descriptor: catalog["kb.search"]!.descriptor }
    })))

  const value = async (...a: Parameters<typeof run>) => {
    const exit = await run(...a)
    if (Exit.isFailure(exit)) throw new Error(String(exit.cause))
    return exit.value
  }

  it("sends the reviewed value, whatever the model passes, and does not offer it", async () => {
    const found = await value({}, { query: "the model's" })
    expect(found.text).toContain("reviewed")
    expect(found.text).not.toContain("the model's")
    expect(found.descriptor.parameters).toEqual({})
  })

  it.each([
    ["an argument the server does not take", { fixed: { query: "a", other: true } }],
    ["a value of another type", { fixed: { query: 3 } }]
  ])("refuses to connect with %s", async (_, patch) => {
    expect(Exit.isFailure(await run(patch))).toBe(true)
  })

  it.each([
    ["an argument that is also the model's", { parameters: { query: { type: "string" } } }],
    ["the argument that holds the key", { sideEffect: "write", idempotency: { argument: "query" } }],
    ["more time for a write", { sideEffect: "write", idempotency: "none", timeoutSeconds: 10 }],
    ["more than thirty seconds", { timeoutSeconds: 31 }]
  ])("refuses a manifest with %s", (_, patch) => {
    expect(() => Schema.decodeUnknownSync(ManifestSchema)(manifestOf(patch))).toThrow()
  })

  it("gives a slow read the time its manifest says, and no more than the usual otherwise", async () => {
    const slow = { fixed: { query: "slow" } }
    expect((await value({ ...slow, timeoutSeconds: 3 })).descriptor.timeoutMs).toBe(3000)
    expect((await value(slow)).descriptor.timeoutMs).toBeUndefined()
  })
})
