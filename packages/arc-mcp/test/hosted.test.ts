// A hosted catalog entry: a server someone else runs. Nothing is installed; the reviewed entry gives its address and
// the key it takes, and connecting checks it as an installed one is checked. Against the real MCP test server.
import { staticSecrets } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Effect, Exit } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { connectionFor, hostedUrlProblem, loadEntry, loadInstalledEntry, mcpCatalog, secretSlotsOf } from "../src"
import { INPUT_SCHEMA, serveHttp } from "./fake-server.mjs"

const manifest = {
  server: { id: "hosted-kb", name: "fake", version: "1.0.0" },
  tools: [{
    name: "hosted-kb.search",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Search articles",
    sideEffect: "read",
    classification: "public",
    capability: "kb.read",
    parameters: { query: { type: "string" } },
    result: { kind: "rows", key: "articles", fields: { articleId: { type: "string" }, title: { type: "string" } } }
  }]
}
const entry = (url: string, over: Record<string, unknown> = {}) => ({
  id: "hosted-kb",
  title: "Hosted knowledge base",
  publisher: "Test",
  description: "Searches articles",
  license: "MIT",
  source: { kind: "manual" },
  version: "1.0.0",
  hosted: { url, key: { slot: "mcp.hosted-kb.key", defaultName: "hosted-kb-acme", description: "Its API key" } },
  assessment: ["Reads articles only."],
  ...over
})

let server: Awaited<ReturnType<typeof serveHttp>>
let root = ""
const write = async (e: unknown) => {
  await mkdir(join(root, "hosted-kb"), { recursive: true })
  await writeFile(join(root, "hosted-kb", "entry.json"), JSON.stringify(e))
  await writeFile(join(root, "hosted-kb", "manifest.json"), JSON.stringify(manifest))
}
const failureOf = async <A, E>(effect: Effect.Effect<A, E>) => {
  const exit = await Effect.runPromiseExit(effect)
  return Exit.isFailure(exit) ? String(exit.cause) : "succeeded"
}

beforeAll(async () => {
  server = await serveHttp({ token: "the-key" })
  root = await mkdtemp(join(tmpdir(), "hosted-catalog-"))
})
afterAll(async () => {
  await server.close()
  await rm(root, { recursive: true, force: true })
})

describe("a hosted catalog entry", () => {
  it("loads with its address and key slot, and has nothing to install", async () => {
    await write(entry(server.url))
    const loaded = await Effect.runPromise(loadEntry(root, "hosted-kb"))
    expect(loaded).toMatchObject({ kind: "hosted", hash: expect.stringMatching(/^sha256:/) })
    expect(secretSlotsOf(loaded.entry)).toEqual([{ slot: "mcp.hosted-kb.key", description: "Its API key" }])
    expect(await failureOf(loadInstalledEntry(root, "hosted-kb"))).toMatch(/nothing to install/)
  })

  it("is reached at its reviewed address with the bound key, and checked as an installed one", async () => {
    await write(entry(server.url))
    const loaded = await Effect.runPromise(loadEntry(root, "hosted-kb"))
    // An address given elsewhere is not used: the reviewed one is.
    const connection = await Effect.runPromise(
      connectionFor(loaded, "acme", { url: "http://elsewhere.example/mcp", keySecret: "hosted-kb-acme" })
    )
    expect(connection).toEqual({ transport: "http", url: server.url, tokenSecret: "hosted-kb-acme" })
    const found = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest: loaded.manifest,
        connections: { acme: connection },
        secrets: staticSecrets({ "hosted-kb-acme": ["the-key"] })
      })
      return yield* catalog["hosted-kb.search"]!.impl(
        { query: "billing" },
        { runId: "r", tenant: "acme", idempotencyKey: "k" }
      )
    })))
    expect(found).toEqual({ articles: [{ articleId: "A-1", title: "billing" }] })

    // Another key is refused by the server, so the connection fails at startup.
    const wrong = Effect.scoped(mcpCatalog({
      manifest: loaded.manifest,
      connections: { acme: connection },
      secrets: staticSecrets({ "hosted-kb-acme": ["not-the-key"] })
    }))
    expect(await failureOf(wrong)).not.toBe("succeeded")
  })

  it("connects at its first call when lazy: while it is down its calls fail, then it is used", async () => {
    await write(entry(server.url))
    const loaded = await Effect.runPromise(loadEntry(root, "hosted-kb"))
    const connection = await Effect.runPromise(connectionFor(loaded, "acme", { keySecret: "hosted-kb-acme" }))
    const before = server.seen("initialize")
    server.cut(true)
    try {
      const outcomes = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const catalog = yield* mcpCatalog({
          manifest: loaded.manifest,
          connections: { acme: connection },
          secrets: staticSecrets({ "hosted-kb-acme": ["the-key"] }),
          lazy: true
        })
        const search = () =>
          catalog["hosted-kb.search"]!.impl({ query: "billing" }, { runId: "r", tenant: "acme", idempotencyKey: "k" })
            .pipe(Effect.map(() => "answered"), Effect.catch((e) => Effect.succeed(String(e.cause))))
        const down = yield* search()
        server.cut(false)
        return { down, up: yield* search() }
      })))
      expect(outcomes).toEqual({ down: "disconnected", up: "answered" })
      expect(server.seen("initialize")).toBe(before + 1)
    } finally {
      server.cut(false)
    }
  })

  it("cannot be connected to without a key bound to its slot", async () => {
    await write(entry(server.url))
    const loaded = await Effect.runPromise(loadEntry(root, "hosted-kb"))
    expect(await failureOf(connectionFor(loaded, "acme"))).toMatch(/no secret is bound to mcp.hosted-kb.key/)
  })

  it("takes https, or plain http to this machine only", () => {
    expect(hostedUrlProblem("https://mcp.example.com/mcp")).toBeUndefined()
    expect(hostedUrlProblem("http://127.0.0.1:5000/mcp")).toBeUndefined()
    expect(hostedUrlProblem("http://mcp.example.com/mcp")).toMatch(/https only/)
    expect(hostedUrlProblem("https://user:pw@mcp.example.com/mcp")).toMatch(/no user/)
    expect(hostedUrlProblem("mcp.example.com")).toBe("not a URL")
  })

  it("is refused with an address that is not allowed, or with what an installed entry holds", async () => {
    await write(entry("http://mcp.example.com/mcp"))
    expect(await failureOf(loadEntry(root, "hosted-kb"))).toMatch(/https only/)
    await write(entry(server.url, { image: "x@sha256:" + "a".repeat(64) }))
    expect(await failureOf(loadEntry(root, "hosted-kb"))).toMatch(/entry.json/)
  })
})
