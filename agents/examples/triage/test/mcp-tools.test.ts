// The triage worker with `MCP_CATALOG=granted`: the servers its tenant's administrator granted, and their versions,
// which a release holds. Against the control API (in memory) and a hosted server that is a real MCP server over HTTP.
import { staticSecrets } from "@agent-platform/arc-config"
import { INPUT_SCHEMA, serveHttp } from "@agent-platform/arc-mcp/testing"
import { canonicalHash } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPluginCatalog
} from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { Effect } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { withMcpTools } from "../src/mcp-tools"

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

let temporal: Temporal
let postgres: Postgres
let closeStore: () => Promise<unknown>
let kb: Awaited<ReturnType<typeof serveHttp>>
let root = ""
let api: Server
let apiUrl = ""
let app: ReturnType<typeof createApp>
const auth = new DevAuthenticator("test", demoUsers)
const asCarol = (method: string, path: string, body: unknown) =>
  app.request(path, {
    method,
    headers: { authorization: `Bearer ${auth.issue("carol", Date.now())}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  })

beforeAll(async () => {
  ;[temporal, postgres] = await Promise.all([startTemporal(), startPostgres()])
  const opened = await openStore(postgres.url("postgres"))
  closeStore = opened.close
  kb = await serveHttp({ token: "the-key" })
  root = await mkdtemp(join(tmpdir(), "triage-catalog-"))
  await mkdir(join(root, "hosted-kb"))
  await writeFile(join(root, "README.md"), "Not an entry: only folders are.")
  await writeFile(
    join(root, "hosted-kb", "entry.json"),
    JSON.stringify({
      id: "hosted-kb",
      title: "Hosted knowledge base",
      publisher: "Test",
      description: "Searches articles",
      license: "MIT",
      source: { kind: "manual" },
      version: "1.0.0",
      hosted: {
        url: kb.url,
        key: { slot: "mcp.hosted-kb.key", defaultName: "hosted-kb-acme", description: "Its API key" }
      },
      assessment: ["Reads articles only."]
    })
  )
  await writeFile(join(root, "hosted-kb", "manifest.json"), JSON.stringify(manifest))
  app = createApp({
    store: opened.store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address),
    plugins: await Effect.runPromise(loadPluginCatalog(root, staticSecrets({}))),
    scopes: {
      levels: ["organization", "tenant"],
      organization: {},
      tenants: { acme: { teams: [], secrets: ["hosted-kb-acme"] } }
    },
    ingestToken: "ingest"
  })
  // The worker reaches the control API over HTTP, as it does in a deployment.
  api = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const answer = await app.request(req.url ?? "/", {
      method: req.method ?? "GET",
      headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])),
      ...(body ? { body } : {})
    })
    res.writeHead(answer.status, { "content-type": "application/json" }).end(await answer.text())
  })
  apiUrl = await new Promise<string>((resolve) =>
    api.listen(0, "127.0.0.1", () => {
      const address = api.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )
  process.env.SECRET_HOSTED_KB_ACME = "the-key"
}, 60_000)
afterAll(async () => {
  delete process.env.SECRET_HOSTED_KB_ACME
  api?.close()
  await kb?.close()
  await temporal?.stop()
  await closeStore?.()
  await postgres?.stop()
  await rm(root, { recursive: true, force: true })
})

describe("the triage worker's catalog tools", () => {
  it("serves a granted hosted server with the bound key, and names its version", async () => {
    const granted = () =>
      Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const { catalog, versions } = yield* withMcpTools(
          {},
          { mode: "granted", tenant: "acme", apiUrl, ingestToken: "ingest", root }
        )
        const found = yield* catalog["hosted-kb.search"]!.impl(
          { query: "billing" },
          { runId: "r", tenant: "acme", idempotencyKey: "k" }
        )
        return { versions: Object.fromEntries([...versions].map(([id, v]) => [id, v.hash])), found }
      })))
    expect(
      (await asCarol("PUT", "/api/config/bindings", {
        level: "tenant",
        scopeId: "",
        slot: "mcp.hosted-kb.key",
        secret: "hosted-kb-acme",
        allowOverride: false
      })).status
    ).toBe(200)
    const [plugin] = await (await app.request("/api/plugins", {
      headers: { authorization: `Bearer ${auth.issue("carol", Date.now())}` }
    })).json() as Array<{ hash: string }>
    expect(
      (await asCarol("POST", "/api/plugins/hosted-kb/grant", {
        entryHash: plugin!.hash,
        tools: ["hosted-kb.search"],
        reason: "triage reads articles"
      })).status
    ).toBe(200)
    expect(await granted()).toEqual({
      versions: { "hosted-kb": plugin!.hash },
      found: { articles: [{ articleId: "A-1", title: "billing" }] }
    })
  })

  it("stops calling a server whose grant is taken back while it runs", async () => {
    const after = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { catalog } = yield* withMcpTools(
        {},
        { mode: "granted", tenant: "acme", apiUrl, ingestToken: "ingest", root }
      )
      const removed = yield* Effect.promise(async () => asCarol("DELETE", "/api/plugins/hosted-kb/grant", {}))
      expect(removed.status).toBe(200)
      return yield* Effect.flip(
        catalog["hosted-kb.search"]!.impl({ query: "billing" }, { runId: "r", tenant: "acme", idempotencyKey: "k" })
      )
    })))
    expect(after).toMatchObject({ _tag: "ToolFailed", cause: "grant_changed" })
  })
})
