// One platform calls another's admitted job over A2A, end to end: the control API and its hook port over HTTP on a real
// Postgres, the generic worker on a real Temporal server, and the travel demo's API. The caller is the A2A client; the
// write it causes waits for a person of the called platform. Only the model is scripted. Needs Docker.
import { a2aClient, type A2aTask } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import {
  createApp,
  createHookApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  poolQueryable,
  PostgresStore
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { travelApi } from "@agent-platform/travel-example"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"

const TASK_QUEUE = "a2a-test"
const root = new URL("../../../", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"))

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )
const served = (fetch: Parameters<typeof serve>[0]["fetch"]) =>
  new Promise<{ url: string; server: ReturnType<typeof serve> }>((resolve) => {
    const server = serve({ fetch, port: 0, hostname: "127.0.0.1" }, (i) => {
      resolve({ url: `http://127.0.0.1:${i.port}`, server })
    })
  })

const travel = travelApi()
const FLIGHT = "FL-auckland-melbourne-2027-04-18-1"
/** The service's own price for it: it refuses an invoice at any other. */
let price = 0

/** Invoices the flight it was called with, then says where the invoice is. */
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const user = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1]!.content
    const { flightId, amount } = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
    const [name, args] = /^1\. /m.test(user)
      ? ["finish_run", { answer: `invoice for ${flightId}` }]
      : ["travel__createInvoice", { note_to_self: "as asked", flightId, amount, travellerName: "Ana" }]
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
      }],
      usage: { prompt_tokens: 11, completion_tokens: 3 }
    }))
  })
})

const auth = new DevAuthenticator("test", demoUsers)

let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: Awaited<ReturnType<typeof served>>
let hook: Awaited<ReturnType<typeof served>>
let worker: Fiber.Fiber<unknown, unknown>
let agents = ""

const call = async (who: string, method: string, path: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${auth.issue(who)}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  return { status: response.status, body: await response.json() as any }
}
const ok = async (who: string, method: string, path: string, body?: unknown) => {
  const response = await call(who, method, path, body)
  expect(response, `${method} ${path}`).toMatchObject({ status: 200 })
  return response.body
}

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())

  agents = await mkdtemp(join(tmpdir(), "a2a-"))
  await writeFile(
    join(agents, "biller.spec.json"),
    JSON.stringify({
      id: "biller",
      name: "Biller",
      description: "Invoices a flight",
      riskTier: "standard",
      instructions: "Invoice the flight you are given.",
      tools: ["travel.createInvoice"],
      output: { answer: { type: "string", description: "The answer" } },
      limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
      model: { provider: "ollama", id: "stand-in" }
    })
  )
  const job = await Effect.runPromise(decodeJob({
    id: "invoicing",
    tenant: "acme",
    name: "Invoice a flight",
    description: "Invoices the flight it is given",
    agentId: "biller",
    input: {},
    manual: false,
    a2a: { clients: ["ordering"], input: { flightId: "string", amount: "number" }, ratePerMinute: 60, maxConcurrent: 3 }
  }))
  const controller = await createTemporalController(temporal.address, TASK_QUEUE)
  const scopes = {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: { acme: { teams: [], secrets: [], a2aClients: { ordering: "a2a-ordering" } } }
  } as const
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller,
    jobs: [job],
    scopes: scopes as never,
    ingestToken: "ingest"
  })
  const hooks = createHookApp({
    jobs: [job],
    store: app.store,
    controller,
    secrets: staticSecrets({ "a2a-ordering": ["ordering-token"] }),
    scopes: scopes as never,
    run: app.run,
    a2a: { api: app.runApi }
  })
  api = await served(app.fetch)
  hook = await served(hooks.fetch)

  const travelUrl = await listen(travel.server)
  const found = await (await fetch(`${travelUrl}/flights?from=Auckland&to=Melbourne&date=2027-04-18`)).json() as {
    flights: Array<{ id: string; price: number }>
  }
  price = found.flights.find((f) => f.id === FLIGHT)!.price

  const { documentFile, baseUrl: _, ...integration } = (await json("agents/examples/travel/demo.json")).integration
  await ok("carol", "POST", "/api/integrations", {
    ...integration,
    baseUrl: travelUrl,
    document: await json(`agents/examples/travel/${documentFile}`)
  })
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: api.url,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: agents,
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: await listen(model)
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )

  // The worker announces the agent; then a manager admits who may call the job.
  const view = async () => (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === "invoicing")
  await vi.waitFor(async () => expect((await view()).agent?.name).toBe("Biller"), { timeout: 60_000, interval: 200 })
  await ok("mia", "POST", "/api/jobs/invoicing/admit", {
    release: (await view()).release,
    view: ["operator"],
    edit: [],
    run: []
  })
}, 600_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  api?.server.close()
  hook?.server.close()
  model.close()
  travel.server.close()
  await app?.dispose()
  await pool?.end()
  if (agents) await rm(agents, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

const caller = () =>
  a2aClient({ cardUrl: `${hook.url}/a2a/invoicing/.well-known/agent-card.json`, token: "ordering-token" })
const send = (messageId: string) => ({
  messageId,
  data: { flightId: FLIGHT, amount: price },
  metadata: {}
})

/** Waits for the approval the task's run asks for, checking the caller is told it is still at work, and decides it. */
const decide = async (client: Awaited<ReturnType<typeof caller>>, task: A2aTask, approved: boolean) => {
  await expect.poll(async () => (await client.get(task.id)).status, { timeout: 60_000 }).toBe("waiting_approval")
  expect((await client.get(task.id)).state).toBe("working")
  const { approvals } = await ok("dave", "GET", `/api/runs/${task.id}`)
  expect(approvals).toMatchObject([{ tool: "travel.createInvoice", status: "pending" }])
  await ok("alice", "POST", `/api/approvals/${approvals[0].id}/decision`, { approved })
}
const state = (client: Awaited<ReturnType<typeof caller>>, id: string) =>
  expect.poll(async () => (await client.get(id)).state, { timeout: 60_000 })

describe("another platform calling an admitted job", () => {
  it("waits while its write waits for a person here, then gets the answer; a repeat makes no second run", async () => {
    const client = await caller()
    const task = await client.send(send("order-1"))
    expect(travel.invoices.size).toBe(0)
    await decide(client, task, true)
    await state(client, task.id).toBe("completed")
    expect(await client.get(task.id)).toMatchObject({
      status: "succeeded",
      output: { answer: `invoice for ${FLIGHT}` }
    })
    expect(travel.invoices.size).toBe(1)
    expect((await client.send(send("order-1"))).id).toBe(task.id)
    expect((await ok("dave", "GET", `/api/runs/${task.id}`)).run.requester).toBe("a2a:ordering")
  }, 120_000)

  it("is told of a rejection, and nothing is written", async () => {
    travel.invoices.clear()
    const client = await caller()
    const task = await client.send(send("order-2"))
    await decide(client, task, false)
    await state(client, task.id).toBe("rejected")
    expect(travel.invoices.size).toBe(0)
  }, 120_000)

  it("can cancel what it started", async () => {
    travel.invoices.clear()
    const client = await caller()
    const task = await client.send(send("order-3"))
    await expect.poll(async () => (await client.get(task.id)).status, { timeout: 60_000 }).toBe("waiting_approval")
    await client.cancel(task.id)
    await state(client, task.id).toBe("canceled")
    expect(travel.invoices.size).toBe(0)
  }, 120_000)
})
