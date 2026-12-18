// A write of a server that cannot tell a repeat, done once: the worker's client, the control API on a real Postgres and
// a real MCP server over HTTP, which counts what reached it. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import { ManifestSchema, mcpCatalog } from "@agent-platform/arc-mcp"
import { INPUT_SCHEMA, serveHttp } from "@agent-platform/arc-mcp/testing"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { createApp, demoUsers, DevAuthenticator, poolQueryable, PostgresStore } from "@agent-platform/control-api"
import { controlApiLedger } from "@agent-platform/control-client"
import { type Postgres, startPostgres } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Effect, Exit, Schema } from "effect"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

const manifest = Schema.decodeUnknownSync(ManifestSchema)({
  server: { id: "fake", name: "fake", version: "1.0.0" },
  tools: [{
    name: "pay.write",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Writes",
    sideEffect: "write",
    idempotency: "ledger",
    classification: "internal",
    capability: "pay.write",
    parameters: { query: { type: "string" } },
    result: { kind: "text" }
  }]
})

let postgres: Postgres
let pool: pg.Pool
let server: Awaited<ReturnType<typeof serveHttp>>
let api: ReturnType<typeof serve>
let apiUrl = ""

beforeAll(async () => {
  ;[postgres, server] = await Promise.all([startPostgres(), serveHttp()])
  pool = new pg.Pool({ connectionString: await postgres.database() })
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  const auth = new DevAuthenticator("test", demoUsers)
  const app = createApp({
    controller: {} as Parameters<typeof createApp>[0]["controller"], // no run is started here
    store,
    auth,
    devAuth: auth,
    ingestTokens: { acme: "acme-token", globex: "globex-token" }
  })
  apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (i) => resolve(`http://127.0.0.1:${i.port}`))
  })
}, 180_000)
afterAll(async () => {
  api.close()
  await server.close()
  await pool.end()
  await postgres.stop()
})

/** One call, on a client of its own, as after a restart: only the ledger can tell it apart from the first. */
const write = (query: string, taskId: string, options: { token?: string; timeoutMs?: number; runId?: string } = {}) =>
  Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const catalog = yield* mcpCatalog({
      manifest,
      connections: { acme: { transport: "http", url: server.url } },
      secrets: staticSecrets({}),
      ledger: controlApiLedger(apiUrl, options.token ?? "acme-token"),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {})
    })
    const ctx = { runId: options.runId ?? taskId, taskId, tenant: "acme", idempotencyKey: `${taskId}:1:pay.write` }
    return yield* Effect.exit(catalog["pay.write"]!.impl({ query }, ctx))
  })))
const calls = () => server.seen("tools/call")

describe("a write done once by the ledger", () => {
  it("sends it once, and answers a repeat with what the first was answered", async () => {
    const before = calls()
    const first = await write("once", "t1")
    const again = await write("once", "t1")
    expect(calls() - before).toBe(1)
    expect(Exit.isSuccess(first) && Exit.isSuccess(again)).toBe(true)
    if (Exit.isSuccess(first) && Exit.isSuccess(again)) {
      expect(again.value).toEqual({ ...first.value, already_done: true })
    }
    await write("once", "t2")
    expect(calls() - before).toBe(2)
  })

  it("holds across the runs of a team: the lead's run is the task", async () => {
    const before = calls()
    await write("team", "lead", { runId: "lead.2.1" })
    await write("team", "lead", { runId: "lead.3.1" })
    expect(calls() - before).toBe(1)
  })

  it("never sends again one whose answer was lost", async () => {
    const before = calls()
    expect(Exit.isFailure(await write("slow", "t3", { timeoutMs: 700 }))).toBe(true)
    const again = await write("slow", "t3")
    expect(Exit.isFailure(again)).toBe(true)
    expect(String(Exit.isFailure(again) && again.cause)).toContain("in_doubt")
    expect(calls() - before).toBe(1)
  })

  it("sends nothing when the ledger does not answer, or the credential is another tenant's", async () => {
    const before = calls()
    for (const token of ["nobody", "globex-token"]) {
      expect(Exit.isFailure(await write("refused", "t4", { token }))).toBe(true)
    }
    expect(calls() - before).toBe(0)
  })
})
