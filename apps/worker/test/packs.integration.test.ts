// An agent pack from nothing to a finished run (docs/agent-packs-plan.md): a tenant admin installs `parcel-desk` of
// packages/testing/packs, the generic worker picks its agents up, a manager admits its job, and the team runs over a
// parcels API of our own; then other settings, and its removal, each under a run that waits for an approval. The control API on a real Postgres, the worker on a real Temporal; only the model is scripted.
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPackCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal, testPacksRoot } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, expect, it } from "vitest"
import { program } from "../src/program"

const TASK_QUEUE = "packs-test"

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

// ---- The parcels API, which takes one key ----

const asked: string[] = []
const refunds: unknown[] = []
const parcels = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (request.headers["x-api-key"] !== "parcels-key") {
      response.statusCode = 401
      return response.end("{}")
    }
    asked.push(`${request.method} ${request.url}`)
    if (request.method === "POST") {
      refunds.push(JSON.parse(body))
      return response.end(JSON.stringify({ refundId: `r-${refunds.length}` }))
    }
    response.end(JSON.stringify({ parcels: [{ parcelId: "p-7", postage: 12.5 }] }))
  })
})

// ---- The model, as one that follows its instructions would act ----

type Call = [string, Record<string, unknown>]
const note = { note_to_self: "as instructed" }
const taskInput = (user: string) => JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
const resultAt = (user: string, step: number) => {
  const result = JSON.parse(new RegExp(`kind="tool_result" step="${step}">(.*?)</untrusted_data>`).exec(user)![1]!)
  return typeof result.text === "string" ? JSON.parse(result.text) : result
}
const stepsSoFar = (user: string) => user.match(/^\d+\. /gm)?.length ?? 0
const hand = (agent: string, task: unknown): Call => [
  "delegate",
  { ...note, tasks: [{ agent, task: JSON.stringify(task) }] }
]
const lead = (user: string): Call => {
  switch (stepsSoFar(user)) {
    case 0:
      return hand("parcel-reader", { days: taskInput(user).days })
    case 1:
      return hand("parcel-payer", JSON.parse(resultAt(user, 1).results[0].output.answer))
    default:
      return ["finish_run", { answer: resultAt(user, 2).results[0].status }]
  }
}
const reader = (user: string): Call =>
  stepsSoFar(user) === 0
    ? ["parcels__listLate", { ...note, days: JSON.parse(taskInput(user).task).days }]
    : ["finish_run", { answer: JSON.stringify(resultAt(user, 1).parcels[0]) }]
const payer = (user: string): Call => {
  const { parcelId, postage } = JSON.parse(taskInput(user).task)
  switch (stepsSoFar(user)) {
    case 0:
      return ["read_skill", { ...note, id: "postage-rules" }]
    case 1:
      return ["parcels__refundPostage", { ...note, parcelId, amount: postage }]
    default:
      return ["finish_run", { answer: resultAt(user, 2).refundId }]
  }
}
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const { messages, tools } = JSON.parse(body) as {
      messages: Array<{ content: string }>
      tools: Array<{ function: { name: string } }>
    }
    const has = (name: string) => tools.some((t) => t.function.name === name)
    const user = messages[1]!.content
    const [name, args] = has("delegate") ? lead(user) : has("parcels__refundPostage") ? payer(user) : reader(user)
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

// ---- The platform ----

const auth = new DevAuthenticator("test", demoUsers)
let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let connection: Connection
let client: Client
let worker: Fiber.Fiber<unknown, unknown>
let specs = ""
let address = ""
let healthPort = 0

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
const started = async () => {
  const ids: string[] = []
  for await (const w of client.workflow.list()) if (w.type === "agentRun") ids.push(w.workflowId)
  return ids
}

/** The agents the worker serves as they are saved now. */
const served = async () => {
  const { agents } = await ok("carol", "GET", "/api/definitions")
  return agents.filter((a: { ready: boolean }) => a.ready).map((a: { id: string }) => a.id)
}
const job = "/api/jobs/acme-late-parcels"
const admit = async () => {
  const { release } = (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === "acme-late-parcels")
  await ok("mia", "POST", `${job}/admit`, { release, view: ["operator"], edit: [], run: ["operator"] })
}
/** Runs the job up to the refund that waits for a person. */
const untilApproval = async () => {
  const { runId } = await ok("bob", "POST", `${job}/run`, {})
  let pending: RunDetail["approvals"][number] | undefined
  await expect.poll(async () => {
    const { approvals } = (await call("alice", "GET", `/api/runs/${runId}.1.1`)).body
    pending = approvals?.find((a: { status: string }) => a.status === "pending")
    return pending !== undefined
  }, { timeout: 60_000 }).toBe(true)
  return { runId: runId as string, pending: pending! }
}

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    scopes: {
      levels: ["organization", "tenant"],
      organization: {},
      tenants: {
        acme: {
          teams: [],
          secrets: [],
          hookSecrets: ["hook-parcels"],
          apiKeys: { "api-parcels": ["127.0.0.1"] }
        }
      }
    },
    packs: await Effect.runPromise(loadPackCatalog(testPacksRoot))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  address = await listen(parcels)
  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection })
  specs = await mkdtemp(join(tmpdir(), "no-specs-")) // nothing in git: every agent comes from the pack
  // A free port: one that was just given out and given back.
  const probe = createServer()
  healthPort = Number(new URL(await listen(probe)).port)
  await new Promise((done) => probe.close(done))
  const env = {
    HEALTH_PORT: String(healthPort),
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: specs,
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: await listen(model)
  }
  process.env.SECRET_API_PARCELS = "parcels-key" // secrets come from the process's environment
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
}, 600_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  delete process.env.SECRET_API_PARCELS
  api?.close()
  model.close()
  parcels.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  if (specs) await rm(specs, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

it("installs, waits for a manager, then runs as a team whose refund waits for an approval", async () => {
  const settings = { address, days: 6 }
  const plan = await ok("carol", "POST", "/api/packs/parcel-desk/plan", { settings })
  expect(plan.blockers).toEqual([])
  await ok("carol", "POST", "/api/packs/parcel-desk/install", { settings, plan: plan.hash })

  // The worker fetches the agents as it does those typed in the console, and serves the very versions installed.
  await expect.poll(served, { timeout: 90_000, interval: 500 }).toEqual([
    "parcel-lead",
    "parcel-payer",
    "parcel-reader"
  ])

  expect((await call("bob", "POST", `${job}/run`, {})).status).toBe(403)
  expect(await started()).toEqual([])
  expect(asked).toEqual([])

  await admit()
  const { pending, runId } = await untilApproval()
  expect(pending).toMatchObject({ tool: "parcels.refundPostage", amount: 12.5 })
  expect(asked).toEqual(["GET /late?days=6"]) // the input the tenant chose, and no refund yet
  await ok("alice", "POST", `/api/approvals/${pending.id}/decision`, { approved: true })

  expect(await client.workflow.getHandle(runId).result()).toMatchObject({
    status: "succeeded",
    output: { answer: "succeeded" }
  })
  expect(refunds).toEqual([{ parcelId: "p-7", amount: 12.5 }])
}, 240_000)

it("stops what was under way when its settings change, and runs with them once a manager admits it again", async () => {
  const { pending, runId } = await untilApproval()
  asked.length = 0
  const before = refunds.length
  const settings = { address, days: 9, model: { provider: "ollama", id: "another-stand-in" } }
  const plan = await ok("carol", "POST", "/api/packs/parcel-desk/plan", { settings })
  expect(plan).toMatchObject({ blockers: [], interrupts: { admissions: ["acme-late-parcels"], runs: 1 } })
  await ok("carol", "POST", "/api/packs/parcel-desk/install", { settings, plan: plan.hash })
  expect((await call("bob", "POST", `${job}/run`, {})).status).toBe(403)
  await expect.poll(served, { timeout: 90_000, interval: 500 }).toEqual([
    "parcel-lead",
    "parcel-payer",
    "parcel-reader"
  ])

  // Approved too late: what was asked for was asked by an agent that is not that one any more.
  await ok("alice", "POST", `/api/approvals/${pending.id}/decision`, { approved: true })
  expect((await client.workflow.getHandle(runId).result() as { status: string }).status).not.toBe("succeeded")
  expect(refunds.length).toBe(before)

  await admit()
  const next = await untilApproval()
  expect(asked).toEqual(["GET /late?days=9"])
  await ok("alice", "POST", `/api/approvals/${next.pending.id}/decision`, { approved: true })
  expect(await client.workflow.getHandle(next.runId).result()).toMatchObject({ status: "succeeded" })
  expect(refunds.length).toBe(before + 1)
}, 240_000)

it("is taken away under two runs, which still end: one is stopped, the other refunds nothing", async () => {
  const stopped = (await untilApproval()).runId
  const { pending, runId } = await untilApproval()
  const before = refunds.length
  const plan = await ok("carol", "POST", "/api/packs/parcel-desk/remove/plan")
  expect(plan).toMatchObject({ blockers: [], interrupts: { admissions: ["acme-late-parcels"], runs: 2 } })
  await ok("carol", "POST", "/api/packs/parcel-desk/remove", { plan: plan.hash })
  expect((await ok("carol", "GET", "/api/definitions")).agents).toEqual([])
  expect((await call("bob", "POST", `${job}/run`, {})).status).toBe(404)

  // They were the tenant's only agents, so its worker has none now. It must go on with the runs all the same.
  const ready = async () => (await fetch(`http://127.0.0.1:${healthPort}/readyz`)).json()
  await expect.poll(ready, { timeout: 60_000, interval: 200 }).toMatchObject({ ready: false, agents: 0 })

  await call("alice", "POST", `/api/approvals/${pending.id}/decision`, { approved: true })
  await ok("bob", "POST", `/api/runs/${stopped}/kill`)
  const outcome = async (id: string) => (await ok("carol", "GET", `/api/runs/${id}`)).run.outcome
  await expect.poll(() => outcome(stopped), { timeout: 30_000, interval: 200 }).toBe("cancelled")
  // Another worker may have its agents, so it looks for one for a minute. It was about to write: that is for a person.
  await expect.poll(() => outcome(runId), { timeout: 100_000, interval: 500 }).toBe("escalated")
  expect(refunds.length).toBe(before)
}, 300_000)
