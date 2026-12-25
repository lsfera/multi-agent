// Two workers of one tenant on two machines, each with the tenant's tool server on it: a call is made by a worker whose
// own server is up. The control API on a real Postgres, both workers on a real Temporal server, and a real MCP server for
// each machine. What the machines' installers say is said here; what they do is tested in apps/installer. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import { INPUT_SCHEMA, serveHttp } from "@agent-platform/arc-mcp/testing"
import { canonicalHash } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPluginCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail
} from "@agent-platform/control-api"
import { startPostgres, startTemporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

const TASK_QUEUE = "tool-hosts-test"
const HOSTS = ["host-a", "host-b"] as const
type Host = typeof HOSTS[number]

// Searches once, then answers.
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [name, args] = body.includes("tool_result")
      ? ["finish_run", { answer: "done" }]
      : ["kb__search", { query: "billing" }]
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
      }]
    }))
  })
})

const entry = {
  id: "kb",
  title: "Knowledge base",
  publisher: "Test",
  description: "Searches articles",
  license: "MIT",
  source: { kind: "manual" },
  version: "1.0.0",
  image: `example/kb@sha256:${"a".repeat(64)}`,
  port: 8000,
  args: [],
  env: {},
  secrets: {},
  assessment: ["Reads articles only."]
}
const manifest = {
  server: { id: "kb", name: "fake", version: "1.0.0" },
  tools: [{
    name: "kb.search",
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
const agent = {
  id: "kb-helper",
  name: "Knowledge base helper",
  description: "Finds articles",
  riskTier: "standard",
  instructions: "Search the knowledge base and name the articles found.",
  tools: ["kb.search"],
  output: { answer: { type: "string", description: "The articles" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

const auth = new DevAuthenticator("test", demoUsers)
const [postgres, temporal, catalog, agents, ...servers] = await Promise.all([
  startPostgres(),
  startTemporal(),
  mkdtemp(join(tmpdir(), "hosts-catalog-")),
  mkdtemp(join(tmpdir(), "hosts-agents-")),
  serveHttp(),
  serveHttp()
])
const on = { "host-a": servers[0]!, "host-b": servers[1]! }
const calls = () => ({ "host-a": on["host-a"].keys.length, "host-b": on["host-b"].keys.length })
const pool = new pg.Pool({ connectionString: await postgres.database(), max: 10 })
pool.on("error", () => {})
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let connection: Connection
let revision = 0
const workers: Array<Fiber.Fiber<unknown, unknown>> = []

const send = async (path: string, headers: Record<string, string>, method: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  expect(response.status, `${method} ${path}`).toBe(200)
  return await response.json() as any
}
const ok = (who: string, method: string, path: string, body?: unknown) =>
  send(path, { authorization: `Bearer ${auth.issue(who, Date.now())}` }, method, body)
/** What the installer of a machine says of the server there. */
const says = (host: Host, state: Record<string, unknown>) =>
  send("/installer/hosts", { "x-installer-token": "installer" }, "POST", {
    host,
    servers: [{ tenant: "acme", serverId: "kb", revision, steps: [], url: on[host].url, ...state }]
  })
const ready = { phase: "ready", healthy: true }

beforeAll(async () => {
  await mkdir(join(catalog, "kb"))
  await writeFile(join(catalog, "kb", "entry.json"), JSON.stringify(entry))
  await writeFile(join(catalog, "kb", "manifest.json"), JSON.stringify(manifest))
  await writeFile(join(agents, "kb-helper.spec.json"), JSON.stringify(agent))
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    installerToken: "installer",
    plugins: await Effect.runPromise(loadPluginCatalog(catalog, staticSecrets({})))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (i) => resolve(`http://127.0.0.1:${i.port}`))
  })
  const modelUrl = await new Promise<string>((resolve) =>
    model.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(model.address() as AddressInfo).port}`))
  )
  connection = await Connection.connect({ address: temporal.address })

  const [plugin] = await ok("carol", "GET", "/api/plugins")
  await ok("carol", "POST", "/api/plugins/kb/grant", {
    entryHash: plugin.hash,
    tools: ["kb.search"],
    reason: "the support team searches it"
  })
  revision = (await ok("carol", "GET", "/api/plugins"))[0].grant.revision
  await Promise.all(HOSTS.map((h) => says(h, ready)))

  for (const host of HOSTS) {
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE,
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: agents,
      CATALOG_DIR: catalog,
      OLLAMA_URL: modelUrl,
      HOST_NAME: host
    }
    workers.push(Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    ))
  }
  await vi.waitFor(async () => {
    expect((await ok("carol", "GET", "/api/agents")).map((a: { id: string }) => a.id)).toContain(agent.id)
  }, { timeout: 60_000, interval: 200 })
}, 240_000)

afterAll(async () => {
  await Promise.all(workers.map((w) => Effect.runPromise(Fiber.interrupt(w))))
  api?.close()
  model.close()
  await app?.dispose()
  await connection?.close()
  await pool.end()
  await Promise.all(servers.map((s) => s.close()))
  await Promise.all([agents, catalog].map((d) => rm(d, { recursive: true, force: true })))
  await Promise.all([postgres.stop(), temporal.stop()])
}, 60_000)

const run = async (): Promise<RunDetail> => {
  const { runId } = await ok("carol", "POST", `/api/agents/${agent.id}/try`, { input: { question: "billing" } })
  await expect.poll(async () => (await ok("carol", "GET", `/api/runs/${runId}`)).run?.outcome, {
    timeout: 60_000,
    interval: 100
  }).toBeDefined()
  return ok("carol", "GET", `/api/runs/${runId}`)
}
const runs = (n: number) => Promise.all(Array.from({ length: n }, run))
const outcomes = (done: readonly RunDetail[]) => [...new Set(done.map((d) => d.run.outcome))]
/** How often a call of the tool is on record, answered or not: a call that was handed on is on it once. */
const recorded = (done: readonly RunDetail[]) =>
  done.map((d) => d.events.filter((e) => e.kind === "tool_call" && e.tool === "kb.search").length)

describe("a tool server on each of a tenant's machines", () => {
  it("is called on the machine of the worker that makes the call", async () => {
    // Until both workers take work.
    await expect.poll(async () => {
      await runs(4)
      return HOSTS.filter((h) => calls()[h] > 0)
    }, { timeout: 60_000 }).toEqual([...HOSTS])
    const before = calls()
    const done = await runs(12)
    expect(outcomes(done)).toEqual(["succeeded"])
    const after = calls()
    for (const h of HOSTS) expect(after[h], h).toBeGreaterThan(before[h])
    expect(after["host-a"] + after["host-b"] - before["host-a"] - before["host-b"]).toBe(12)
  }, 90_000)

  it("is called on the other machine when it is not up on this one, once, and on record once", async () => {
    await says("host-a", { phase: "failed", detail: "image: no such image" })
    const before = calls()
    const done = await runs(12)
    expect(outcomes(done)).toEqual(["succeeded"])
    expect(calls()).toEqual({ "host-a": before["host-a"], "host-b": before["host-b"] + 12 })
    expect(recorded(done)).toEqual(done.map(() => 1))
    const client = new Client({ connection })
    for (const { run } of done) {
      const history = JSON.stringify(await client.workflow.getHandle(run.id).fetchHistory())
      if (history.includes("ServedElsewhere")) await keepHistory(client, run.id, "handed-to-another-machine")
    }
    await says("host-a", ready)
  }, 90_000)

  it("is not called where it has just died, though nobody has said so yet", async () => {
    await on["host-a"].close()
    const before = calls()
    const done = await runs(12)
    expect(outcomes(done)).toEqual(["succeeded"])
    expect(calls()["host-b"]).toBe(before["host-b"] + 12)
    expect(recorded(done)).toEqual(done.map(() => 1))
  }, 90_000)

  it("fails its calls at once where it is up nowhere, and the run goes on", async () => {
    await on["host-b"].close()
    await Promise.all(HOSTS.map((h) => says(h, { phase: "ready", healthy: false })))
    const began = Date.now()
    const [done] = await runs(1)
    // It is not looked for on other machines for a minute first.
    expect(Date.now() - began).toBeLessThan(30_000)
    expect(done!.events.find((e) => e.kind === "tool_result")).toMatchObject({ tool: "kb.search", ok: false })
  }, 90_000)
})
