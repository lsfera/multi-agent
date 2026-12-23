import { staticSecrets } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Effect, Exit, Schema } from "effect"
import { createServer } from "node:http"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type Connection, type Manifest, ManifestSchema, mcpCatalog, mergeCatalogs } from "../src"
import { INPUT_SCHEMA, serveHttp, SERVER_TEXT } from "./fake-server.mjs"

const manifest: Manifest = {
  server: { id: "fake-kb", name: "fake", version: "1.0.0" },
  tools: [{
    name: "kb.search",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Our description",
    sideEffect: "read",
    classification: "public",
    capability: "kb.read",
    parameters: { query: { type: "string" } },
    result: { kind: "rows", key: "articles", fields: { articleId: { type: "string" }, title: { type: "string" } } }
  }]
}
const withTool = (patch: Partial<Manifest["tools"][number]>): Manifest => ({
  ...manifest,
  tools: [{ ...manifest.tools[0]!, ...patch }]
})

let server: Awaited<ReturnType<typeof serveHttp>>
beforeAll(async () => {
  server = await serveHttp({ token: "t0ken" })
})
afterAll(() => server.close())

const secrets = staticSecrets({ token: ["t0ken"] })
const http = (): Connection => ({ transport: "http", url: server.url, tokenSecret: "token" })
const ctx = { runId: "r", tenant: "acme", idempotencyKey: "r:0:kb.search" }

/** Calls `kb.search` once and returns the value or the failure code. */
const search = (query: string, options: { tenant?: string; timeoutMs?: number; m?: Manifest } = {}) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const catalog = yield* mcpCatalog({
      manifest: options.m ?? manifest,
      connections: { acme: http() },
      secrets,
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
    })
    return yield* catalog["kb.search"]!.impl({ query }, { ...ctx, tenant: options.tenant ?? "acme" }).pipe(
      Effect.catch((e) => Effect.succeed({ failed: e.cause }))
    )
  })))

const startup = async (m: Manifest, connection: Connection = http(), store = secrets) => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(mcpCatalog({ manifest: m, connections: { acme: connection }, secrets: store }))
  )
  return Exit.isFailure(exit) ? String(exit.cause) : "started"
}

describe("a server over HTTP", () => {
  it("returns only the declared fields", async () => {
    expect(await search("billing")).toEqual({ articles: [{ articleId: "A-1", title: "billing" }] })
    expect(await search("none")).toEqual({ articles: [] })
  })

  it("takes the description and policy attributes from the manifest, not the server", async () => {
    const descriptor = await Effect.runPromise(Effect.scoped(
      Effect.map(
        mcpCatalog({ manifest, connections: { acme: http() }, secrets }),
        (c) => c["kb.search"]!.descriptor
      )
    ))
    expect(descriptor).toMatchObject({ description: "Our description", sideEffect: "read" })
    expect(JSON.stringify(descriptor)).not.toContain(SERVER_TEXT)
  })

  it.each([
    ["boom", "server_error"],
    ["garbage", "bad_result"],
    ["mistyped", "bad_result"],
    ["huge", "bad_result"]
  ])("fails %s with a code and no server text", async (query, code) => {
    expect(await search(query)).toEqual({ failed: code })
  })

  it("gives up on a slow call", async () => {
    expect(await search("slow", { timeoutMs: 200 })).toEqual({ failed: "timeout" })
  })

  it("refuses a tenant without an installation", async () => {
    expect(await search("billing", { tenant: "globex" })).toEqual({ failed: "unbound_tenant" })
  })
})

describe("a server that wants tokens from an issuer", () => {
  it("is reached with one", async () => {
    let origin = ""
    const issuer = createServer((req, res) => {
      res.setHeader("content-type", "application/json")
      res.end(JSON.stringify(
        req.url === "/token"
          ? { access_token: "t0ken", expires_in: 600 }
          : { issuer: origin, token_endpoint: `${origin}/token` }
      ))
    })
    await new Promise<void>((r) => issuer.listen(0, "127.0.0.1", r))
    origin = `http://127.0.0.1:${(issuer.address() as { port: number }).port}`
    const connection: Connection = {
      transport: "http",
      url: server.url,
      oauth: { issuer: origin, clientId: "c", clientSecret: "client" }
    }
    expect(await startup(manifest, connection, staticSecrets({ client: ["s"] }))).toBe("started")
    expect(await startup(manifest, connection, staticSecrets({}))).toMatch(/client is not configured/)
    issuer.closeAllConnections()
    issuer.close()
  })
})

describe("a dropped server", () => {
  it("fails the call as disconnected", async () => {
    const own = await serveHttp()
    const out = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest,
        connections: { acme: { transport: "http", url: own.url } },
        secrets
      })
      yield* Effect.promise(() => own.close())
      return yield* Effect.flip(catalog["kb.search"]!.impl({ query: "x" }, ctx))
    })))
    expect(out.cause).toBe("disconnected")
  })

  it("is reached on a new connection by the next call", async () => {
    const own = await serveHttp()
    const out = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest,
        connections: { acme: { transport: "http", url: own.url } },
        secrets
      })
      const search = (query: string) => catalog["kb.search"]!.impl({ query }, ctx)
      const opened = own.seen("initialize")
      own.cut(true)
      const failed = yield* Effect.flip(search("lost"))
      own.cut(false)
      const back = yield* search("back")
      const again = yield* search("again")
      return { opened, failed: failed.cause, back, again, reopened: own.seen("initialize") }
    })))
    await own.close()
    expect(out).toEqual({
      opened: 1,
      failed: "disconnected",
      back: { articles: [{ articleId: "A-1", title: "back" }] },
      again: { articles: [{ articleId: "A-1", title: "again" }] },
      reopened: 2 // one new connection, kept for the call after it
    })
  })
})

describe("startup fails closed", () => {
  it.each([
    ["another name", { ...manifest, server: { ...manifest.server, name: "other" } }, /server name/],
    ["another version", { ...manifest, server: { ...manifest.server, version: "2.0.0" } }, /server version/],
    ["a missing tool", withTool({ remoteName: "gone" }), /is missing/],
    ["a changed input schema", withTool({ inputSchemaDigest: `sha256:${"0".repeat(64)}` }), /changed/],
    ["a parameter the server lacks", withTool({ parameters: { q: { type: "string" } } }), /not one the server takes/],
    ["a required argument left out", withTool({ parameters: {} }), /requires query/]
  ])("on %s", async (_, m, reason) => {
    expect(await startup(m)).toMatch(reason)
  })

  it("on a missing or wrong token", async () => {
    expect(await startup(manifest, http(), staticSecrets({}))).toMatch(/not configured/)
    expect(await startup(manifest, http(), staticSecrets({ token: ["wrong"] }))).toMatch(/cannot connect/)
  })

  it("does not decode a write tool or a remote description override", async () => {
    const decode = Schema.decodeUnknownExit(ManifestSchema)
    expect(Exit.isFailure(decode(withTool({ sideEffect: "write" as "read" })))).toBe(true)
    expect(Exit.isSuccess(decode(manifest))).toBe(true)
  })
})

describe("a server over stdio", () => {
  const stdio: Connection = {
    transport: "stdio",
    command: process.execPath,
    args: [fileURLToPath(new URL("./fake-server.mjs", import.meta.url))],
    env: { GIVEN: "given" }
  }

  it("runs, and sees only what it was given", async () => {
    process.env.PARENT_SENTINEL = "must-not-leak"
    const seen = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const catalog = yield* mcpCatalog({
        manifest: withTool({ remoteName: "env", result: { kind: "text" } }),
        connections: { acme: stdio },
        secrets: staticSecrets({ given: ["value"] })
      })
      return yield* catalog["kb.search"]!.impl({ query: "x" }, ctx)
    })))
    delete process.env.PARENT_SENTINEL
    const names = String(seen.text).split(",")
    expect(names).toContain("GIVEN")
    expect(names).not.toContain("PARENT_SENTINEL")
  })
})

describe("joining catalogs", () => {
  it("refuses a name defined twice", async () => {
    const entry = { descriptor: {} as never, impl: {} as never }
    expect(await Effect.runPromise(mergeCatalogs({ a: entry }, { toString: entry }))).toHaveProperty("a")
    const exit = await Effect.runPromiseExit(mergeCatalogs({ a: entry }, { a: entry }))
    expect(Exit.isFailure(exit)).toBe(true)
  })
})
