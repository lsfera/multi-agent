// A saved API tried by hand, from the console's request to the API it is about: the control API on a real Postgres asks
// the generic worker through a real Temporal, and the worker calls a made-up API over HTTP. No agent, no model, no run.
import { staticSecrets } from "@agent-platform/arc-config"
import type { TriedOperation } from "@agent-platform/contracts"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  runId,
  tenantId
} from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import { startPostgres, startTemporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest"
import { savedIntegrations, tryOperation } from "../src/integrations"
import { program } from "../src/program"

const KEY = "stock-subscription-key"
const TASK_QUEUE = "try-test"
const acme = tenantId("acme")

/** An invented API that wants a key, and answers in as many ways as one can. */
const received: string[] = []
const upstream = createServer((request, response) => {
  received.push(`${request.method} ${request.url}`)
  const path = request.url!.split("?")[0]
  const key = request.headers["x-stock-key"]
  if (key !== KEY) return void response.writeHead(401).end()
  if (path === "/items") return void response.end(JSON.stringify([{ id: "I-1", count: 0, seen: key }]))
  if (path === "/big") return void response.end(JSON.stringify("x".repeat(40_000)))
  if (path === "/plain") return void response.end("all is well")
  if (path !== "/slow") response.writeHead(404).end()
})

const [temporal, postgres, folder] = await Promise.all([
  startTemporal(),
  startPostgres(),
  mkdtemp(join(tmpdir(), "no-agents-"))
])
const { store, pool } = await openStore(postgres.url("postgres"))
const auth = new DevAuthenticator("test", demoUsers)
const controller = await createTemporalController(temporal.address, TASK_QUEUE)
const app = createApp({
  store,
  auth,
  devAuth: auth,
  controller,
  ingestToken: "ingest",
  scopes: {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: { acme: { teams: [], secrets: [], apiKeys: { "api-acme-stock": ["127.0.0.1", "localhost"] } } }
  }
})
const asCarol = async (path: string, body: unknown) => {
  const response = await app.request(path, {
    method: "POST",
    headers: { authorization: `Bearer ${auth.issue("carol", Date.now())}`, "content-type": "application/json" },
    body: JSON.stringify(body)
  })
  return { status: response.status, body: await response.json() as any }
}
const ask = async (operation: string, args: Record<string, unknown> = {}, id = "stock"): Promise<TriedOperation> => {
  const { body, status } = await asCarol(`/api/integrations/${id}/try`, { tool: `${id}.${operation}`, args })
  expect(status, JSON.stringify(body)).toBe(200)
  return body
}

const get = (operationId: string, parameters: unknown[] = []) => ({ get: { operationId, parameters } })
const save = async (id: string, baseUrl: string) => {
  const operations = ["listItems", "getItem", "big", "plain", "slow", "removeItem"]
  const saved = await asCarol("/api/integrations", {
    id,
    baseUrl,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: {
        "/items": get("listItems", [
          { name: "count", in: "query", schema: { type: "integer" } },
          { name: "sort", in: "query", schema: { type: "string", enum: ["id", "count"] } }
        ]),
        "/items/{id}": {
          ...get("getItem", [{ name: "id", in: "path", required: true, schema: { type: "string" } }]),
          delete: {
            operationId: "removeItem",
            parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }]
          }
        },
        "/big": get("big"),
        "/plain": get("plain"),
        "/slow": get("slow")
      }
    },
    operations: operations.map((o) => ({
      id: o,
      description: o,
      classification: "internal",
      ...(o === "plain" ? { keep: ["status"] } : {})
    })),
    subscription: { header: "x-stock-key", secret: "api-acme-stock" }
  })
  expect(saved.status, JSON.stringify(saved.body)).toBe(200)
}

let api: ReturnType<typeof serve>
let apiUrl = ""
let worker: Fiber.Fiber<unknown, unknown>

beforeAll(async () => {
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  const { port } = upstream.address() as AddressInfo
  await new Promise<void>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      apiUrl = `http://127.0.0.1:${info.port}`
      resolve()
    })
  })
  process.env.SECRET_API_ACME_STOCK = KEY
  await save("stock", `http://127.0.0.1:${port}`)
  await save("inside", `http://localhost:${port}`) // the same, by a name the worker was not told of
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: folder,
    REST_INTERNAL_HOSTS: "127.0.0.1"
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
})
afterAll(async () => {
  await Effect.runPromise(Fiber.interrupt(worker))
  delete process.env.SECRET_API_ACME_STOCK
  api.close()
  upstream.closeAllConnections()
  upstream.close()
  await app.dispose()
  await pool.end().catch(() => {})
  await Promise.all([postgres.stop(), temporal.stop(), rm(folder, { recursive: true, force: true })])
})
beforeEach(() => void received.splice(0))

it("gives what an agent would be given, by a worker that serves no agent yet", async () => {
  // The key goes to the API and to nobody else, though the API says it back.
  expect(await ask("listItems", { count: 3, sort: "id" })).toEqual({
    ok: true,
    answer: JSON.stringify([{ id: "I-1", count: 0, seen: "[key]" }])
  })
  expect(received).toEqual(["GET /items?count=3&sort=id"])
  const audit = await Effect.runPromise(store.listAudit(runId("-")))
  expect(audit.at(-1)?.outcome).toBe("acme stock tried stock.listItems by carol")
  // It is no run: nothing is listed, and nothing waits.
  expect(await Effect.runPromise(store.listRuns(acme, { limit: 10 }))).toEqual([])
})

it("says why there is no answer", async () => {
  const [gone, big, plain, slow, inside] = await Promise.all([
    ask("getItem", { id: "I-9" }),
    ask("big"),
    ask("plain"),
    ask("slow"),
    ask("listItems", {}, "inside")
  ])
  expect(gone).toEqual({ ok: false, reason: "refused", status: 404 })
  expect(big).toEqual({ ok: false, reason: "too_large" })
  expect(plain).toEqual({ ok: false, reason: "unreadable_answer" })
  expect(slow).toEqual({ ok: false, reason: "timeout" })
  expect(inside).toEqual({ ok: false, reason: "blocked_address" })
  expect(received.sort()).toEqual(["GET /big", "GET /items/I-9", "GET /plain", "GET /slow"])

  process.env.SECRET_API_ACME_STOCK = "another"
  expect(await ask("listItems")).toEqual({ ok: false, reason: "refused", status: 401 })
  delete process.env.SECRET_API_ACME_STOCK
  received.splice(0)
  expect(await ask("listItems")).toEqual({ ok: false, reason: "no_key" })
  expect(received).toEqual([]) // not asked without it
  process.env.SECRET_API_ACME_STOCK = KEY
})

it("calls nothing that changes something, was changed meanwhile, or is another tenant's, whoever asks it to", async () => {
  const control = { apiUrl, ingestToken: "ingest", tenant: "acme" }
  const saved = (await Effect.runPromise(savedIntegrations(control))).get("stock")!
  const made = (over: Record<string, unknown>) =>
    Effect.runPromise(
      tryOperation({
        ...control,
        secrets: staticSecrets({ "api-acme-stock": [KEY] }),
        internalHosts: new Set(["127.0.0.1"])
      })({
        tenant: acme,
        integration: "stock",
        version: saved.version,
        tool: "stock.getItem",
        args: { id: "I-1" },
        ...over
      })
    )
  expect(await made({ tool: "stock.removeItem" })).toEqual({ ok: false, reason: "failed" })
  expect(await made({ version: "of-before" })).toEqual({ ok: false, reason: "changed" })
  expect(await made({ tenant: tenantId("globex") })).toEqual({ ok: false, reason: "changed" })
  expect(await made({ integration: "none" })).toEqual({ ok: false, reason: "changed" })
  expect(await made({ args: { id: ".." } })).toEqual({ ok: false, reason: "bad_arguments" })
  expect(received).toEqual([])
  expect(await made({})).toEqual({ ok: false, reason: "refused", status: 404 })
})
