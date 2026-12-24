// Two generic workers of one tenant, as on two hosts, whose agents differ for a while: in a rolling update (each host
// has its own copy of the specs) and in the seconds after an agent is changed in the console. Two API instances on one
// real Postgres, a real Temporal server, a stand-in for the API the agent reads and a scripted model. Needs Docker.
import {
  createApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  poolQueryable,
  PostgresStore
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

const TASK_QUEUE = "versions-test"
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** How many reads a run makes before it ends, and how long the model thinks: a run lasts across a change. */
const READS = 14
const THINKS_MS = 600

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const user = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1]!.content
    const reads = user.split(/kind="tool_result/).length - 1
    const quick = user.includes("quickly")
    const [name, args] = reads < (quick ? 1 : READS)
      ? ["stock__listItems", { page: reads }]
      : ["finish_run", { answer: "done" }]
    setTimeout(() => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
        }]
      }))
    }, quick ? 20 : THINKS_MS)
  })
})
const upstream = createServer((_, response) => void response.end(JSON.stringify([{ id: "I-1", count: 0 }])))

const auth = new DevAuthenticator("test", demoUsers)
let postgres: Postgres
let temporal: Temporal
let connection: Connection
const pools: pg.Pool[] = []
const apps: Array<ReturnType<typeof createApp>> = []
const servers: Array<{ close: () => unknown }> = [model, upstream]
/** A worker on each host, and the folder of specs that host has. */
const hosts: Array<{ specs: string; worker: Fiber.Fiber<unknown, unknown> }> = []

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as { port: number }).port}`))
  )

let turn = 0
const call = async (who: string, method: string, path: string, body?: unknown) => {
  const response = await apps[turn++ % 2]!.request(path, {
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

const clerk = {
  id: "clerk",
  name: "Clerk",
  description: "Reads the stock",
  riskTier: "standard",
  instructions: "Read, then answer.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 25, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}
const giveHost = (n: number, spec: Record<string, unknown>) =>
  writeFile(join(hosts[n]!.specs, "clerk.spec.json"), JSON.stringify(spec))

const agent = async (id: string) => (await ok("carol", "GET", "/api/agents")).find((a: any) => a.id === id)
const jobView = async () => (await ok("mia", "GET", "/api/jobs")).find((j: any) => j.id === "count")
const admit = async () =>
  ok("mia", "POST", "/api/jobs/count/admit", {
    release: (await jobView()).release,
    view: [],
    edit: [],
    run: ["operator"]
  })
/** How often an agent was written down as registered. */
const registrations = async (id: string): Promise<number> =>
  Number(
    (await pools[0]!.query(
      "SELECT count(*) AS n FROM audit WHERE step = 'agent.registered' AND outcome LIKE $1",
      [`${id} for %`]
    )).rows[0].n
  )
const ended = async (ids: string[]): Promise<string[]> => {
  const statuses = () => Promise.all(ids.map(async (id) => (await ok("carol", "GET", `/api/runs/${id}`)).run))
  await expect.poll(async () => (await statuses()).filter((r) => r.outcome === undefined).length, {
    timeout: 90_000,
    interval: 200
  }).toBe(0)
  const last = await Promise.all(ids.map((id) => ok("carol", "GET", `/api/runs/${id}`)))
  // One that did not succeed says why.
  return last.map(({ audit, run }) =>
    run.outcome === "succeeded" ? run.outcome : audit.slice(-3).map((a: any) => `${a.step} ${a.outcome}`).join(", ")
  )
}
const times = <A>(n: number, f: () => Promise<A>) => Promise.all(Array.from({ length: n }, f))

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  const [modelUrl, upstreamUrl] = await Promise.all([listen(model), listen(upstream)])
  connection = await Connection.connect({ address: temporal.address })
  const job = await Effect.runPromise(
    decodeJob({ id: "count", tenant: "acme", name: "Count", agentId: "clerk", input: { what: "all" }, manual: true })
  )
  const url = await postgres.database()
  for (const first of [true, false]) {
    const pool = new pg.Pool({ connectionString: url, max: 8 })
    pool.on("error", () => {})
    pools.push(pool)
    const store = new PostgresStore(poolQueryable(pool))
    if (first) await Effect.runPromise(store.ensureSchema())
    apps.push(createApp({
      store,
      auth,
      devAuth: auth,
      controller: await createTemporalController(temporal.address, TASK_QUEUE),
      jobs: [job],
      ingestToken: "ingest"
    }))
  }
  let n = 0
  const apiUrl = await new Promise<string>((resolve) => {
    servers.push(serve({
      fetch: (r: Request) => apps[n++ % 2]!.fetch(r),
      port: 0,
      hostname: "127.0.0.1"
    }, (i) => resolve(`http://127.0.0.1:${i.port}`)))
  })
  await ok("carol", "POST", "/api/integrations", {
    id: "stock",
    baseUrl: upstreamUrl,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: {
        "/items": {
          get: { operationId: "listItems", parameters: [{ name: "page", in: "query", schema: { type: "integer" } }] }
        }
      }
    },
    operations: [{ id: "listItems", description: "Items", classification: "internal" }]
  })
  for (const host of [0, 1]) {
    const specs = await mkdtemp(join(tmpdir(), `versions-${host}-`))
    await writeFile(join(specs, "clerk.spec.json"), JSON.stringify(clerk))
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE,
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: specs,
      OLLAMA_URL: modelUrl,
      REST_INTERNAL_HOSTS: "127.0.0.1"
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    hosts.push({ specs, worker })
  }
  await vi.waitFor(async () => expect((await jobView())?.agent).toBeDefined(), { timeout: 60_000, interval: 200 })
  await admit()
}, 600_000)

afterAll(async () => {
  await Promise.all(hosts.map((h) => Effect.runPromise(Fiber.interrupt(h.worker))))
  for (const s of servers) s.close()
  await Promise.all(apps.map((a) => a.dispose()))
  await connection?.close()
  await Promise.all(pools.map((p) => p.end()))
  await Promise.all(hosts.map((h) => rm(h.specs, { recursive: true, force: true })))
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

/** Whether a run had to look for a worker with its version. */
const looked = async (client: Client, id: string) =>
  JSON.stringify(await client.workflow.getHandle(id).fetchHistory()).includes(
    Buffer.from(JSON.stringify("other-version")).toString("base64")
  )

const start = async (): Promise<string> => (await ok("dave", "POST", "/api/jobs/count/run", {})).runId

describe("two workers of one tenant whose agents differ for a while", () => {
  it("carries on in a rolling update: no run is parked, one registration, one admission", async () => {
    const before = (await agent("clerk")).specHash
    expect(await registrations("clerk")).toBe(1) // two workers said the same thing at the same time
    // Which of them said so is kept, so that its next word can correct a first one that was slow on its way.
    const by = (await pools[0]!.query("SELECT served_by FROM agents WHERE id = 'clerk'")).rows[0].served_by
    expect(by).toMatch(/^[0-9a-f-]{36}$/)
    const underWay = await times(8, start)

    // The second host is updated while they run. The first still has the version they began with.
    await giveHost(1, { ...clerk, instructions: "Read, then answer briefly." })
    await expect.poll(async () => (await agent("clerk")).specHash, { timeout: 60_000 }).not.toBe(before)
    const after = (await agent("clerk")).specHash
    expect(await ended(underWay)).toEqual(underWay.map(() => "succeeded"))

    // The new version is what counts, and it is the one a manager admits, however often the first host says otherwise.
    await admit()
    const next = await times(8, start)
    // Both begin to serve again meanwhile, for another agent's sake. That makes the first host's version no newer.
    await ok("carol", "POST", "/api/definitions/agents", { ...clerk, id: "bystander", name: "Bystander" })
    const until = Date.now() + 20_000
    while (Date.now() < until) {
      expect((await agent("clerk")).specHash).toBe(after)
      await pause(100)
    }
    expect(await ended(next)).toEqual(next.map(() => "succeeded"))

    await giveHost(0, { ...clerk, instructions: "Read, then answer briefly." })
    await pause(8_000)
    expect((await jobView()).admission).toMatchObject({ status: "admitted" })
    expect(await registrations("clerk")).toBe(2)
  }, 240_000)

  it("runs what was just made or changed in the console, though one of them has not seen it yet", async () => {
    const own = { ...clerk, id: "own-clerk", name: "Own clerk", limits: { maxSteps: 5, approvalTimeoutMs: 60_000 } }
    const trials = async (instructions: string, method: string, path: string) => {
      const was = (await agent("own-clerk"))?.specHash
      await ok("carol", method, `/api/definitions/agents${path}`, { ...own, instructions })
      await expect.poll(async () => (await agent("own-clerk"))?.specHash ?? was, { timeout: 60_000, interval: 50 })
        .not.toBe(was)
      const ids = await times(
        6,
        async () => (await ok("carol", "POST", "/api/agents/own-clerk/try", { input: { what: "quickly" } })).runId
      )
      expect(await ended(ids)).toEqual(ids.map(() => "succeeded"))
      const client = new Client({ connection })
      for (const id of ids) {
        if (await looked(client, id)) await keepHistory(client, id, "waited-for-its-version")
      }
    }
    await trials("Read.", "POST", "")
    await trials("Read again.", "PUT", "/own-clerk")
    expect(await registrations("own-clerk")).toBe(2)
  }, 240_000)
})
