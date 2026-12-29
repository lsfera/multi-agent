// One platform calls another's admitted job over A2A, end to end: each with its own control API on a real Postgres and
// generic worker on a real Temporal server, and the travel demo's API. The called platform (B) holds the job and its
// hook port; the calling one (A) has agents that name it as a peer. The write a call causes waits for a person of B.
// Only the model is scripted. Needs Docker.
import { a2aClient, type A2aTask } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import {
  createApp,
  createHookApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  loadPeerCatalog,
  poolQueryable,
  PostgresStore
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { travelApi } from "@agent-platform/travel-example"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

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
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const input = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
    const { flightId, amount } = input
    const acted = /^1\. /m.test(user)
    // An agent of platform A hands the whole of its input to the peer it is told to, and says what came back.
    const peer = /Ask the peer (\w+)\./.exec(system)?.[1]
    const answered = () => {
      const found = /kind="tool_result" step="1">(.*?)<\/untrusted_data>/.exec(user)
      const [result] = JSON.parse(found![1]!).results
      return { answer: `${result.status}: ${result.output?.answer ?? "nothing"}` }
    }
    const [name, args] = peer
      ? acted
        ? ["finish_run", answered()]
        : ["delegate", { tasks: [{ agent: peer, task: JSON.stringify({ flightId, amount }) }] }]
      : acted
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
    headers: { authorization: `Bearer ${auth.issue(who, Date.now())}`, "content-type": "application/json" },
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

// ---- Platform A: agents that ask platform B ----

const QUEUE_A = "a2a-caller"
/** One peer per way it can go: patient, given up on after 3 s, not there, and one that asks back. */
const PEERS = [["billing", 120], ["hasty", 3], ["gone", 60], ["asking", 3600]] as const

/** Not one of our platforms, which never ask: its every task wants an answer from its caller first. */
let askingUrl = ""
const askingCalls: string[] = []
const asking = createServer((request, response) => {
  response.setHeader("content-type", "application/json")
  if (request.method === "GET") {
    return response.end(JSON.stringify({
      name: "Asks back",
      description: "Asks its caller a question",
      version: "1",
      supportedInterfaces: [{ url: askingUrl, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["application/json"],
      defaultOutputModes: ["application/json"],
      skills: [{ id: "invoicing", name: "Invoicing", description: "Invoices", tags: [] }]
    }))
  }
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const { id, method } = JSON.parse(body) as { id: unknown; method: string }
    askingCalls.push(method)
    const task = {
      id: "asked-1",
      contextId: "c-1",
      status: {
        state: method === "CancelTask" ? "TASK_STATE_CANCELED" : "TASK_STATE_INPUT_REQUIRED",
        message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: "Which traveller?" }] }
      }
    }
    response.end(JSON.stringify({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task } : task }))
  })
})

let callerApp: ReturnType<typeof createApp>
let callerApi: Awaited<ReturnType<typeof served>>
let callerWorker: Fiber.Fiber<unknown, unknown>
let callerPool: pg.Pool
let connection: Connection
let temporalClient: Client
let peerDir = ""
let callerAgents = ""

const startCaller = async () => {
  callerPool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  callerPool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(callerPool))
  await Effect.runPromise(store.ensureSchema())

  peerDir = await mkdtemp(join(tmpdir(), "peers-"))
  callerAgents = await mkdtemp(join(tmpdir(), "a2a-caller-"))
  askingUrl = await listen(asking)
  for (const [id, timeoutSeconds] of PEERS) {
    const url = id === "gone" ? "http://127.0.0.1:9" : id === "asking" ? askingUrl : hook.url
    await mkdir(join(peerDir, id))
    await writeFile(
      join(peerDir, id, "peer.json"),
      JSON.stringify({
        id,
        card: `${url}/a2a/invoicing/.well-known/agent-card.json`,
        skill: "invoicing",
        secret: "a2a-acme-billing",
        description: "Invoices a flight",
        classification: "internal",
        capability: "billing.ask",
        timeoutSeconds
      })
    )
    await writeFile(
      join(callerAgents, `ask-${id}.spec.json`),
      JSON.stringify({
        id: `ask-${id}`,
        name: `Asks ${id}`,
        description: "Has a flight invoiced elsewhere",
        riskTier: "standard",
        instructions: `Ask the peer ${id}.`,
        tools: [],
        peers: [id],
        output: { answer: { type: "string", description: "The answer" } },
        limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
        model: { provider: "ollama", id: "stand-in" }
      })
    )
  }
  callerApp = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, QUEUE_A),
    ingestToken: "ingest",
    jobs: [
      await Effect.runPromise(decodeJob({
        id: "order",
        tenant: "acme",
        name: "Order",
        description: "Has a flight invoiced by the other platform",
        agentId: "ask-billing",
        input: { flightId: FLIGHT, amount: price },
        manual: true
      }))
    ],
    peers: await Effect.runPromise(loadPeerCatalog(peerDir)),
    scopes: {
      levels: ["organization", "tenant"],
      organization: {},
      tenants: {
        acme: {
          teams: [],
          secrets: [],
          peers: PEERS.map(([id]) => id),
          apiKeys: { "a2a-acme-billing": ["127.0.0.1"] }
        }
      }
    } as never
  })
  callerApi = await served(callerApp.fetch)
  process.env.SECRET_A2A_ACME_BILLING = "ordering-token" // secrets come from the process's environment
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE: QUEUE_A,
    CONTROL_API_URL: callerApi.url,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: callerAgents,
    PEER_CATALOG_DIR: peerDir,
    OLLAMA_URL: `http://127.0.0.1:${(model.address() as { port: number }).port}`
  }
  callerWorker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
  connection = await Connection.connect({ address: temporal.address })
  temporalClient = new Client({ connection })
}

const ask = (peer: string, workflowId: string, extra: Record<string, unknown> = {}) =>
  temporalClient.workflow.start("agentRun", {
    taskQueue: `${QUEUE_A}.acme`,
    workflowId,
    args: [{
      agentId: `ask-${peer}`,
      tenant: "acme",
      requester: "dave",
      input: { flightId: FLIGHT, amount: price },
      ...extra
    }]
  })
const callerDetail = async (runId: string) => {
  const response = await callerApp.request(`/api/runs/${runId}`, {
    headers: { authorization: `Bearer ${auth.issue("dave", Date.now())}` }
  })
  return await response.json() as any
}
/** The task A's run was given by B, as A noted it. */
const taskOfRun = async (runId: string) => {
  let id: string | undefined
  await vi.waitFor(async () => {
    id = (await callerDetail(runId)).audit?.find((a: { step: string }) => a.step.startsWith("peer:"))?.outcome.slice(5)
    expect(id).toBeDefined()
  }, { timeout: 60_000, interval: 200 })
  return id!
}
/** Decides on B what A's run waits for. */
const decideOnB = async (taskId: string, approved: boolean) => {
  let id: string | undefined
  await vi.waitFor(async () => {
    id = (await ok("dave", "GET", `/api/runs/${taskId}`)).approvals?.find((a: any) => a.status === "pending")?.id
    expect(id).toBeDefined()
  }, { timeout: 60_000, interval: 200 })
  await ok("alice", "POST", `/api/approvals/${id}/decision`, { approved })
}
const statusOnB = async (taskId: string) => (await ok("dave", "GET", `/api/runs/${taskId}`)).run.status

describe("an agent asking a peer on another platform", () => {
  beforeAll(startCaller, 600_000)
  afterAll(async () => {
    if (callerWorker) await Effect.runPromise(Fiber.interrupt(callerWorker))
    callerApi?.server.close()
    asking.close()
    delete process.env.SECRET_A2A_ACME_BILLING
    await callerApp?.dispose()
    await connection?.close()
    await callerPool?.end()
    await Promise.all([peerDir, callerAgents].map((d) => d && rm(d, { recursive: true, force: true })))
  }, 120_000)

  it("waits while B's write waits for a person of B, then has B's answer", async () => {
    travel.invoices.clear()
    const run = await ask("billing", "ask-1")
    const task = await taskOfRun("ask-1")
    expect(travel.invoices.size).toBe(0)
    await decideOnB(task, true)
    expect(await run.result()).toMatchObject({
      status: "succeeded",
      output: { answer: `succeeded: invoice for ${FLIGHT}` }
    })
    await keepHistory(temporalClient, "ask-1", "peer-approved-by-b")
    expect(travel.invoices.size).toBe(1)
    const { events } = await callerDetail("ask-1")
    expect(events.find((e: any) => e.kind === "delegation")).toMatchObject({ tasks: [{ agent: "billing" }] })
    expect(events.find((e: any) => e.kind === "peer"))
      .toMatchObject({ peer: "billing", taskId: task, status: "succeeded" })
  }, 180_000)

  it("runs as a job of A, admitted with the peer it asks", async () => {
    travel.invoices.clear()
    const asked = async (who: string, method: string, path: string, body?: unknown) => {
      const response = await callerApp.request(path, {
        method,
        headers: { authorization: `Bearer ${auth.issue(who, Date.now())}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
      const answer = await response.json() as any
      expect(response.status, `${path}: ${JSON.stringify(answer)}`).toBe(200)
      return answer
    }
    const view = async () => (await asked("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === "order")
    await vi.waitFor(async () => expect((await view()).agent?.name).toBe("Asks billing"), { timeout: 60_000 })
    // The manager is told where its tasks go.
    expect((await view()).agent.peers).toMatchObject([{ id: "billing", host: "127.0.0.1", classification: "internal" }])
    await asked("mia", "POST", "/api/jobs/order/admit", {
      release: (await view()).release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
    const { runId } = await asked("dave", "POST", "/api/jobs/order/run", {})
    await decideOnB(await taskOfRun(runId), true)
    await vi.waitFor(async () => expect((await callerDetail(runId)).run.status).toBe("succeeded"), { timeout: 60_000 })
    expect(travel.invoices.size).toBe(1)
  }, 180_000)

  it("is told when B rejects", async () => {
    travel.invoices.clear()
    const run = await ask("billing", "ask-2")
    await decideOnB(await taskOfRun("ask-2"), false)
    expect(await run.result()).toMatchObject({ output: { answer: "rejected: nothing" } })
    expect(travel.invoices.size).toBe(0)
  }, 180_000)

  it("tells B to stop when its own run is stopped", async () => {
    travel.invoices.clear()
    const run = await ask("billing", "ask-3")
    const task = await taskOfRun("ask-3")
    await vi.waitFor(async () => expect(await statusOnB(task)).toBe("waiting_approval"), { timeout: 60_000 })
    await run.signal("kill")
    expect(await run.result()).toMatchObject({ status: "cancelled" })
    await keepHistory(temporalClient, "ask-3", "peer-stopped-with-its-caller")
    expect((await callerDetail("ask-3")).events.find((e: any) => e.kind === "peer"))
      .toMatchObject({ peer: "billing", taskId: task, status: "cancelled" })
    await vi.waitFor(async () => expect(await statusOnB(task)).toBe("cancelled"), { timeout: 60_000 })
    expect(travel.invoices.size).toBe(0)
  }, 180_000)

  it("gives up after the peer's time, for a person to look, and tells B to stop", async () => {
    travel.invoices.clear()
    const run = await ask("hasty", "ask-4")
    const task = await taskOfRun("ask-4")
    expect(await run.result()).toMatchObject({ status: "escalated" })
    await keepHistory(temporalClient, "ask-4", "peer-gives-up-after-its-time")
    await vi.waitFor(async () => expect(await statusOnB(task)).toBe("cancelled"), { timeout: 60_000 })
    expect(travel.invoices.size).toBe(0)
  }, 180_000)

  it("ends for a person to look when the peer cannot be reached", async () => {
    const run = await ask("gone", "ask-5")
    expect(await run.result()).toMatchObject({ status: "escalated" })
  }, 180_000)

  it("ends soon for a person to look when the peer asks for input, with its question on record", async () => {
    const run = await ask("asking", "ask-7")
    // Its time is an hour: nothing of it is waited.
    expect(await run.result()).toMatchObject({ status: "escalated" })
    expect(askingCalls).toEqual(["SendMessage", "CancelTask"])
    await keepHistory(temporalClient, "ask-7", "peer-asks-for-input")
    expect((await callerDetail("ask-7")).events.find((e: any) => e.kind === "peer"))
      .toMatchObject({ peer: "asking", taskId: "asked-1", status: "escalated", output: { text: "Which traveller?" } })
  }, 60_000)

  it("in a trial, asks nobody", async () => {
    const run = await ask("billing", "ask-6", { trial: {} })
    expect(await run.result()).toMatchObject({ status: "would_write" })
    expect((await callerDetail("ask-6")).audit.map((a: { step: string }) => a.step)).not.toContain("peer:billing")
  }, 180_000)
})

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
