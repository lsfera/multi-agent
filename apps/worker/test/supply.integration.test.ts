// The supply demo (agents/examples/supply) as it is in git, on two platforms: each with its own control API on a real
// Postgres and generic worker on a real Temporal server. Platform A's order desk asks its own stock keeper over A2A,
// which asks platform B's buyer, whose purchase order waits for a person of B. Only the model is scripted. Needs Docker.
import { configProvider, staticSecrets } from "@agent-platform/arc-config"
import {
  createApp,
  createHookApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadJobs,
  loadPeerCatalog,
  loadScopes,
  loadSkillCatalog,
  poolQueryable,
  PostgresStore
} from "@agent-platform/control-api"
import { supplyApi } from "@agent-platform/supply-example"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber } from "effect"
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"

const demo = fileURLToPath(new URL("../../../agents/examples/supply/", import.meta.url))
const json = async (path: string) => JSON.parse(await readFile(join(demo, path), "utf8"))
const TOKENS = { SECRET_A2A_ACME_STOCK: "stock-token", SECRET_A2A_ACME_PURCHASING: "purchasing-token" }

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

// ---- The model: each of the three agents does what its spec asks, from what it has been told so far ----

/** What the buyer was told on its last turn, to check the skill it read is there. */
let buyerSystem = ""

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const input = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!) as {
      sku: string
      quantity: number
    }
    const results = [...user.matchAll(/kind="tool_result" step="\d+">(.*?)<\/untrusted_data>/g)].map((m) => m[1]!)
    const last = results.at(-1) ?? ""
    // What a tool answered is JSON inside JSON.
    const number = (name: string) =>
      Number(new RegExp(`"${name}":(\\d+)`).exec(results.join().replaceAll("\\", ""))![1])
    const said = () => {
      const [asked] = (JSON.parse(last) as { results: Array<{ status: string; output?: { answer?: string } }> }).results
      return `${asked!.status}: ${asked!.output?.answer ?? "nothing"}`
    }
    const ask = (agent: string, quantity: number) =>
      ["delegate", { tasks: [{ agent, task: JSON.stringify({ sku: input.sku, quantity }) }] }] as const
    const finish = (answer: string) => ["finish_run", { answer }] as const
    const note_to_self = "as asked"

    let call: readonly [string, Record<string, unknown>]
    if (system.includes("You take one customer order")) {
      call = results.length === 0 ? ask("stock", input.quantity) : finish(said())
    } else if (system.includes("Read the stock with getStock")) {
      if (results.length === 0) call = ["warehouse__getStock", { note_to_self, sku: input.sku }]
      else if (results.length === 1) call = ask("purchasing", input.quantity - number("available"))
      else call = finish(said())
    } else {
      buyerSystem = system
      if (results.length === 0) call = ["read_skill", { note_to_self, id: "reorder-rules" }]
      else if (results.length === 1) call = ["supplier__getOffer", { note_to_self, sku: input.sku }]
      else if (results.length === 2) {
        const quantity = Math.ceil(input.quantity / number("packSize")) * number("packSize")
        const amount = quantity * number("unitPrice")
        call = ["supplier__createPurchaseOrder", { note_to_self, sku: input.sku, quantity, amount }]
      } else call = finish(`ordered: ${last}`)
    }
    const [name, args] = call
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

// ---- The two platforms, from the demo's files ----

const auth = new DevAuthenticator("test", demoUsers)
const supply = supplyApi()

let postgres: Postgres
let temporal: Temporal
let temporary = ""
const stops: Array<() => unknown> = []

interface Platform {
  readonly call: (who: string, method: string, path: string, body?: unknown) => Promise<any>
  /** The runs of one agent. */
  readonly runsOf: (agentId: string) => Promise<Array<{ id: string; status: string }>>
}
let a: Platform
let b: Platform

/** A hook port open before the platform behind it exists, so peers can name its address. */
const hookPort = async () => {
  let hooks: ReturnType<typeof createHookApp> | undefined
  const port = await served((request) => hooks ? hooks.fetch(request) : new Response(null, { status: 503 }))
  stops.push(() => port.server.close())
  return { url: port.url, open: (app: ReturnType<typeof createHookApp>) => void (hooks = app) }
}

const platform = async (
  name: "a" | "b",
  port: Awaited<ReturnType<typeof hookPort>>,
  peerDir: string | undefined,
  supplyUrl: string,
  modelUrl: string
): Promise<Platform> => {
  const dir = join(demo, `platform-${name}`)
  const queue = `supply-test-${name}`
  const pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  pool.on("error", () => {})
  stops.push(() => pool.end())
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  const documents = await Effect.runPromise(configProvider({
    documents: { "scopes.json": join(dir, "scopes.json") },
    folders: { jobs: join(dir, "jobs") }
  }))
  const jobs = await Effect.runPromise(loadJobs(documents))
  const scopes = await Effect.runPromise(loadScopes(documents))
  const skills = await Effect.runPromise(loadSkillCatalog(join(demo, "skills")))
  const peers = peerDir ? await Effect.runPromise(loadPeerCatalog(peerDir)) : undefined
  const controller = await createTemporalController(temporal.address, queue, queue)
  const app = createApp({
    store,
    auth,
    devAuth: auth,
    controller,
    jobs,
    scopes,
    skills,
    ...(peers ? { peers } : {}),
    ingestToken: "ingest"
  })
  stops.push(() => app.dispose())
  port.open(createHookApp({
    jobs,
    store: app.store,
    controller,
    secrets: staticSecrets(Object.fromEntries([
      ["a2a-acme-stock", [TOKENS.SECRET_A2A_ACME_STOCK]],
      ["a2a-acme-purchasing", [TOKENS.SECRET_A2A_ACME_PURCHASING]]
    ])),
    scopes,
    skills,
    ...(peers ? { peers } : {}),
    run: app.run,
    a2a: { api: app.runApi }
  }))
  const api = await served(app.fetch)
  stops.push(() => api.server.close())

  const call: Platform["call"] = async (who, method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${auth.issue(who, Date.now())}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    const answer = await response.json()
    expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(200)
    return answer
  }

  const { integration, alsoAdmit } = await json(`platform-${name}/demo.json`)
  const { documentFile: _, baseUrl: __, ...rest } = integration
  await call("carol", "POST", "/api/integrations", {
    ...rest,
    baseUrl: supplyUrl,
    document: await json("openapi.json")
  })
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE: queue,
    CONTROL_API_URL: api.url,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: join(dir, "agents"),
    SKILLS_DIR: join(demo, "skills"),
    ...(peerDir ? { PEER_CATALOG_DIR: peerDir } : {}),
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: modelUrl
  }
  const worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
  stops.push(() => Effect.runPromise(Fiber.interrupt(worker)))

  // As demo-test does: each job admitted once the worker has announced its agent.
  for (const id of alsoAdmit as string[]) {
    const view = async () =>
      (await call("mia", "GET", "/api/jobs") as Array<{ id: string; release: string; agent?: unknown }>)
        .find((j) => j.id === id)!
    await vi.waitFor(async () => expect((await view()).agent).toBeDefined(), { timeout: 60_000, interval: 200 })
    await call("mia", "POST", `/api/jobs/${id}/admit`, {
      release: (await view()).release,
      view: ["operator", "approver"],
      edit: [],
      run: ["operator"]
    })
  }

  return {
    call,
    runsOf: async (agentId) =>
      (await call("dave", "GET", "/api/runs") as Array<{ id: string; status: string; agentId: string }>)
        .filter((r) => r.agentId === agentId)
  }
}

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  temporary = await mkdtemp(join(tmpdir(), "supply-"))
  Object.assign(process.env, TOKENS) // secrets come from the process's environment
  const supplyUrl = await listen(supply.server)
  const modelUrl = await listen(model)
  const [portA, portB] = [await hookPort(), await hookPort()]

  // The demo's peers, at the addresses these hook ports got.
  await cp(join(demo, "platform-a/peers"), temporary, { recursive: true })
  for (const [id, port] of [["stock", portA], ["purchasing", portB]] as const) {
    const file = join(temporary, id, "peer.json")
    const peer = JSON.parse(await readFile(file, "utf8")) as { card: string }
    const card = new URL(peer.card)
    await writeFile(file, JSON.stringify({ ...peer, card: `${port.url}${card.pathname}` }))
  }
  // Platform A's scopes allow its tokens to go to localhost, where the demo's platforms are.
  for (const id of ["stock", "purchasing"]) {
    const file = join(temporary, id, "peer.json")
    await writeFile(file, (await readFile(file, "utf8")).replace("127.0.0.1", "localhost"))
  }

  b = await platform("b", portB, undefined, supplyUrl, modelUrl)
  a = await platform("a", portA, temporary, supplyUrl, modelUrl)
}, 600_000)

afterAll(async () => {
  for (const stop of stops.reverse()) await stop()
  model.close()
  supply.server.close()
  for (const name of Object.keys(TOKENS)) delete process.env[name]
  if (temporary) await rm(temporary, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

// ---- The chain ----

const order = async (job: string) => (await a.call("bob", "POST", `/api/jobs/${job}/run`, {})).runId as string
const runOn = async (p: Platform, id: string) => (await p.call("dave", "GET", `/api/runs/${id}`))
const finished = async (id: string, status = "succeeded") => {
  await vi.waitFor(async () => expect((await runOn(a, id)).run.status).toBe(status), { timeout: 90_000, interval: 300 })
  return runOn(a, id)
}
/** What platform A's order desk said in the end. */
const answerOf = (detail: { events: Array<{ kind: string }> }) => JSON.stringify(detail.events)

/** The buyer's run on B that waits for a person, and what it asks approval for. */
const waitingOnB = async () => {
  let found: { runId: string; approval: { id: string; tool: string } } | undefined
  await vi.waitFor(async () => {
    const run = (await b.runsOf("buyer")).find((r) => r.status === "waiting_approval")
    expect(run).toBeDefined()
    const approval = (await runOn(b, run!.id)).approvals.find((x: any) => x.status === "pending")
    expect(approval).toBeDefined()
    found = { runId: run!.id, approval }
  }, { timeout: 90_000, interval: 300 })
  return found!
}
const decide = (approvalId: string, approved: boolean) =>
  b.call("alice", "POST", `/api/approvals/${approvalId}/decision`, { approved })

describe("the supply demo: order → stock → purchasing, on two platforms", () => {
  it("orders what is missing once a person of platform B approves", async () => {
    supply.orders.clear()
    const run = await order("order-lights")
    const { approval } = await waitingOnB()
    expect(approval.tool).toBe("supplier.createPurchaseOrder")
    expect((await runOn(a, run)).run.status).not.toBe("succeeded")
    expect(supply.orders.size).toBe(0)
    await decide(approval.id, true)
    const detail = await finished(run)
    // 15 in stock of 40: 25 are missing, and whole packs of 10 are sold.
    expect([...supply.orders.values()]).toMatchObject([{ sku: "BIKE-LIGHT", quantity: 30, amount: 240 }])
    expect(answerOf(detail)).toContain("PO-5001")
    expect(buyerSystem).toContain("Suppliers sell whole packs only")
  }, 180_000)

  it("is told when platform B rejects, and nothing is ordered", async () => {
    supply.orders.clear()
    const run = await order("order-lights")
    await decide((await waitingOnB()).approval.id, false)
    expect(answerOf(await finished(run))).toContain("rejected")
    expect(supply.orders.size).toBe(0)
  }, 180_000)

  it("is told when what is missing costs more than platform B's cap, without asking anyone", async () => {
    supply.orders.clear()
    const before = (await b.runsOf("buyer")).map((r) => r.id)
    const run = await order("order-lights-many")
    expect(answerOf(await finished(run))).toContain("denied")
    const [refused] = (await b.runsOf("buyer")).filter((r) => !before.includes(r.id))
    expect(refused).toMatchObject({ status: "failed", outcome: "denied" })
    expect((await runOn(b, refused!.id)).approvals).toEqual([])
    expect(supply.orders.size).toBe(0)
  }, 180_000)

  it("stops the whole chain when the order is stopped on platform A", async () => {
    supply.orders.clear()
    const run = await order("order-lights")
    const buyer = (await waitingOnB()).runId
    await a.call("bob", "POST", `/api/runs/${run}/kill`)
    await finished(run, "cancelled")
    await vi.waitFor(async () => expect((await runOn(b, buyer)).run.status).toBe("cancelled"), {
      timeout: 90_000,
      interval: 300
    })
    expect(supply.orders.size).toBe(0)
  }, 180_000)
})
