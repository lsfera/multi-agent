// A remote agent added from the console, end to end: the control API on a real Postgres has the generic worker read its
// card through a real Temporal, a tenant admin saves it and an agent that asks it, and that agent's run hands it a task
// over A2A and gets its answer. A change of the remote agent is another release, which the worker takes up with no
// restart. The remote agent is an A2A server of the test's own, and only the model is scripted. Needs Docker.
import { type A2aOps, agentCard, serveRpc } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import { Peers } from "@agent-platform/arc-runtime"
import type { ReadCardResult } from "@agent-platform/contracts"
import { createApp, createTemporalController, demoUsers, DevAuthenticator } from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import { startPostgres, startTemporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo, Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it } from "vitest"
import { a2aPeers } from "../src/peers"
import { program } from "../src/program"
import { offersNow } from "../src/sources"

const TASK_QUEUE = "console-peers-test"
const TOKEN = "the-forecaster-s-token"

const listen = (server: Server) =>
  new Promise<number>((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)))

// The remote agent: its card, and one skill that answers a task the second time it is asked about it.
const asked: Array<{ what: string; authorization: string | undefined }> = []
const tasks: unknown[] = []
const ops: A2aOps = {
  send: async (request) => {
    tasks.push(request.data ?? request.text)
    return { id: "f-1", contextId: "f-1", state: "working", status: "running" }
  },
  get: async (id) => ({ id, contextId: id, state: "completed", status: "succeeded", output: { units: 12 } }),
  cancel: async (id) => ({ id, contextId: id, state: "canceled", status: "canceled" }),
  list: async (r) => ({ tasks: [], nextPageToken: "", pageSize: r.pageSize, totalSize: 0 })
}
let forecaster = ""
const remote = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", async () => {
    const { authorization } = request.headers
    asked.push({ what: `${request.method} ${request.url}`, authorization })
    if (authorization !== `Bearer ${TOKEN}`) return void response.writeHead(401).end()
    response.setHeader("content-type", "application/json")
    if (request.method === "GET") {
      return void response.end(JSON.stringify(agentCard({
        name: "Forecaster",
        description: "Forecasts demand",
        url: `${forecaster}/a2a`,
        version: "1",
        skill: { id: "forecast", name: "Forecast", description: "Next month's demand" }
      })))
    }
    const version = request.headers["a2a-version"]
    response.end(
      JSON.stringify(await serveRpc(ops, JSON.parse(body), typeof version === "string" ? version : undefined))
    )
  })
})

/** Hands its question to the remote agent, then says what came back. */
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const user = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1]!.content
    const found = /kind="tool_result" step="1">(.*?)<\/untrusted_data>/.exec(user)
    const said = () => {
      const [result] = (JSON.parse(found![1]!) as { results: Array<{ status: string; output?: { units?: number } }> })
        .results
      return { answer: `${result!.status}: ${result!.output?.units ?? "nothing"} units` }
    }
    const [name, args] = found
      ? ["finish_run", said()]
      : ["delegate", { tasks: [{ agent: "forecast", task: JSON.stringify({ sku: "A-1" }) }] }]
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
    tenants: { acme: { teams: [], secrets: [], apiKeys: { "a2a-forecast": ["127.0.0.1", "localhost"] } } }
  }
})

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
const jobOf = async () => (await ok("mia", "GET", "/api/jobs"))[0]

/** Admits the release in force once a worker serves it. */
const admit = () =>
  expect.poll(async () => {
    const { release } = await jobOf()
    const body = { release, view: ["operator"], edit: [], run: ["operator"] }
    return (await call("mia", "POST", "/api/jobs/ask-forecast/admit", body)).status
  }, { timeout: 60_000, interval: 500 }).toBe(200)

/** Runs the job to its end and gives back what the run answered. */
const answered = async () => {
  const { runId } = await ok("dave", "POST", "/api/jobs/ask-forecast/run", {})
  await expect.poll(async () => (await call("dave", "GET", `/api/runs/${runId}`)).body.run?.status, {
    timeout: 60_000
  }).toBe("succeeded")
  return ok("dave", "GET", `/api/runs/${runId}`)
}

let api: ReturnType<typeof serve>
let worker: Fiber.Fiber<unknown, unknown>
let apiUrl = ""

beforeAll(async () => {
  const [port, modelPort] = await Promise.all([listen(remote), listen(model)])
  forecaster = `http://127.0.0.1:${port}`
  apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  process.env.SECRET_A2A_FORECAST = TOKEN
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: folder,
    // The remote agent of this test is on this machine, which the operator has to list.
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: `http://127.0.0.1:${modelPort}`
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
})
afterAll(async () => {
  await Effect.runPromise(Fiber.interrupt(worker))
  delete process.env.SECRET_A2A_FORECAST
  api.close()
  for (const server of [remote, model]) {
    server.closeAllConnections()
    server.close()
  }
  await app.dispose()
  await pool.end().catch(() => {})
  await Promise.all([postgres.stop(), temporal.stop(), rm(folder, { recursive: true, force: true })])
})

const readCard = (card: string): Promise<ReadCardResult> =>
  ok("carol", "POST", "/api/peers/card", { card, secret: "a2a-forecast" })

it("has its card read by a worker, is saved, and is asked by a run; a change of it is another release", async () => {
  const card = `${forecaster}/.well-known/agent-card.json`
  // By a name the worker was not told of, it is inside the network, and nothing is sent there.
  expect(await readCard(card.replace("127.0.0.1", "localhost"))).toEqual({ ok: false, reason: "blocked_address" })
  expect(asked).toEqual([])
  expect(await readCard(card)).toEqual({
    ok: true,
    name: "Forecaster",
    description: "Forecasts demand",
    wantsToken: true,
    skills: [{ id: "forecast", name: "Forecast", description: "Next month's demand" }]
  })
  // It sends no task.
  expect(asked).toEqual([{ what: "GET /.well-known/agent-card.json", authorization: `Bearer ${TOKEN}` }])

  const peer = {
    id: "forecast",
    card,
    skill: "forecast",
    description: "Forecasts demand",
    classification: "internal",
    timeoutSeconds: 60,
    secret: "a2a-forecast"
  }
  await ok("carol", "POST", "/api/peers", peer)
  await ok("carol", "POST", "/api/definitions/agents", {
    id: "planner",
    name: "Planner",
    description: "Plans",
    riskTier: "standard",
    instructions: "Ask the forecaster.",
    tools: [],
    peers: ["forecast"],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
    model: { provider: "ollama", id: "stand-in" }
  })
  await ok("carol", "POST", "/api/definitions/jobs", {
    id: "ask-forecast",
    name: "Ask for a forecast",
    agentId: "planner",
    input: { sku: "A-1" },
    manual: true
  })
  await admit()
  const first = await answered()
  expect(first.run.outcome).toBe("succeeded")
  expect(JSON.stringify(first.events)).toContain("succeeded: 12 units")
  expect(tasks).toEqual([{ sku: "A-1" }])
  expect(asked.every((r) => r.authorization === `Bearer ${TOKEN}`)).toBe(true)
  expect(asked.map((r) => r.what)).toContain("POST /a2a")

  const admitted = await jobOf()
  await ok("carol", "PUT", "/api/peers/forecast", { ...peer, description: "Forecasts next month's demand" })
  const changed = await jobOf()
  expect([changed.admission.status, changed.release === admitted.release]).toEqual(["stale", false])
  await admit()
  expect((await answered()).run.outcome).toBe("succeeded")
  expect(tasks).toHaveLength(2)

  // One saved at an address inside that the worker was not told of: what the worker makes of it is asked nothing. One of
  // git would be, as this machine is open to those.
  await ok("carol", "POST", "/api/peers", { ...peer, id: "inside", card: card.replace("127.0.0.1", "localhost") })
  const { offers } = await Effect.runPromise(
    offersNow({ apiUrl, ingestToken: "ingest", tenant: "acme" }, { databases: [], catalog: [] })
  )
  const peers = offers.flatMap((o) => o.kind === "peer" ? [o] : [])
  expect(peers.map((p) => [p.id, p.origin])).toEqual([["peer:forecast", "console"], ["peer:inside", "console"]])
  const before = asked.length
  const refused = await Effect.runPromise(
    Effect.flatMap(Peers, (p) => Effect.flip(p.send({ peer: "inside", messageId: "m-1", task: "{}", hops: 1 }))).pipe(
      Effect.provide(a2aPeers(peers, staticSecrets({ "a2a-forecast": [TOKEN] }), new Set(["127.0.0.1"])))
    )
  )
  expect(refused).toMatchObject({ _tag: "PeerFailed", refused: true })
  expect(asked).toHaveLength(before)
}, 180_000)
