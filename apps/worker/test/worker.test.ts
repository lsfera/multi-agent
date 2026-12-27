// The generic worker against the real control API, REST server, workflow and policy. The API behind the integration and
// the model are local stand-ins, so nothing outside this process is called.
import { fileConfig, staticConfig, staticSecrets, tenantsRoot } from "@agent-platform/arc-config"
import { dbCatalogRoot, loadSource } from "@agent-platform/arc-db"
import { decodeSpec, ModelGateway, openAICompatGateway, routingGateway } from "@agent-platform/arc-llm"
import { loadEntry } from "@agent-platform/arc-mcp"
import { tenantQueue, workflowsPath } from "@agent-platform/arc-runtime"
import { boxServer } from "@agent-platform/box/server"
import { reply } from "@agent-platform/box/step"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  runId,
  tenantId
} from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import { startPostgres, startTemporal, testCatalogRoot } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { bundleWorkflowCode } from "@temporalio/worker"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { savedIntegrations, serveIntegration } from "../src/integrations"
import { program } from "../src/program"
import { apiOffers, type Offer, plan, versionOf, withWholeTeams } from "../src/sources"
import { loadSpecs } from "../src/specs"

const KEY = "stock-subscription-key"

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

// An invented API that wants a key.
const received: Array<{ url: string; key: string }> = []
const upstream = createServer((request, response) => {
  const key = String(request.headers["x-stock-key"] ?? "")
  received.push({ url: request.url ?? "", key })
  if (key !== KEY) return void response.writeHead(401).end()
  response.end(JSON.stringify([{ id: "I-1", count: 0 }, { id: "I-2", count: 7 }]))
})

// Answers as an OpenAI-compatible model would: one tool call, then a result once it has seen what came back.
const prompts: string[] = []
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    prompts.push(body)
    const user = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1]!.content
    const [name, args] = /kind=\\?"(tool_result|error)/.test(user)
      ? ["finish_run", { answer: "I-1 is out of stock" }]
      : ["stock__listItems", {}]
    // One question is answered slowly at first, so a test can act while the call is under way.
    const wait = user.includes("take your time") && name === "stock__listItems" ? 8_000 : 0
    setTimeout(() => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
        }]
      }))
    }, wait)
  })
})

const spec = {
  id: "stock-assistant",
  name: "Stock assistant",
  description: "Answers questions about stock",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 1000 },
  model: { provider: "ollama", id: "stand-in" }
}

// One real Temporal for the file: the API starts runs on it, and the worker below serves them.
const server = await startTemporal()
const auth = new DevAuthenticator("test", demoUsers)
// The API's store is a real Postgres, as a deployment has.
const postgres = await startPostgres()
const { store, pool } = await openStore(postgres.url("postgres"))
const acme = tenantId("acme")
const agents = async () => Effect.runPromise(store.listAgents(acme))
const audit = async (run: string) => Effect.runPromise(store.listAudit(runId(run)))
const versions = async () =>
  (await pool.query("SELECT kind, hash, name FROM definition_versions")).rows as Array<
    { kind: string; hash: string; name: string }
  >
/** Only acme's, in its own folder of the content. */
const houseStyle = { id: "house-style", description: "How we write", text: "Short sentences." }
const allowedHosts: Record<string, string[]> = { "api-acme-stock": ["127.0.0.1"] }
const app = createApp({
  store,
  auth,
  devAuth: auth,
  controller: await createTemporalController(server.address),
  ingestToken: "ingest",
  skills: { list: () => [], ownOf: (tenant) => tenant === "acme" ? [houseStyle] : [] },
  scopes: {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: { acme: { teams: [], secrets: [], apiKeys: allowedHosts } }
  }
})
const asCarol = (path: string, method: string, body?: unknown) =>
  Promise.resolve(app.request(path, {
    method,
    headers: { authorization: `Bearer ${auth.issue("carol", Date.now())}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }))

let upstreamUrl = ""
let modelUrl = ""
let apiUrl = ""
let api: ReturnType<typeof serve>

const addStock = async (description = "Items and their counts") => {
  const response = await asCarol("/api/integrations", "POST", {
    id: "stock",
    baseUrl: upstreamUrl,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: { "/items": { get: { operationId: "listItems" } } }
    },
    operations: [{ id: "listItems", description, classification: "internal" }],
    subscription: { header: "x-stock-key", secret: "api-acme-stock" }
  })
  expect(response.status).toBe(200)
}

beforeAll(async () => {
  upstreamUrl = await listen(upstream)
  modelUrl = await listen(model)
  await new Promise<void>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      apiUrl = `http://127.0.0.1:${info.port}`
      resolve()
    })
  })
})
afterAll(async () => {
  api.close()
  upstream.close()
  model.close()
  await app.dispose()
  await pool.end().catch(() => {})
  await postgres.stop()
  await server.stop()
})

const control = () => ({ apiUrl, ingestToken: "ingest", tenant: "acme" })

describe("agent specs", () => {
  it("loads the specs shipped with the repository", async () => {
    const folders = { agents: new URL("../../../agents/specs", import.meta.url).pathname, tenants: tenantsRoot }
    const specs = await Effect.runPromise(loadSpecs(fileConfig({ documents: {}, folders }), "acme"))
    expect(specs.map((s) => s.id)).toContain("holidays-assistant")
    expect(await Effect.runPromise(loadSpecs(fileConfig({ documents: {}, folders }), "globex"))).toEqual([])
  })

  it("stops on a bad file or two agents with one id; an empty folder is fine", async () => {
    const failure = async (documents: Record<string, string>) =>
      (await Effect.runPromise(Effect.flip(loadSpecs(staticConfig(documents), "acme")))).message
    expect(await failure({ "agents/a.spec.json": "{" })).toBe("agents/a.spec.json: not JSON")
    expect(await failure({ "agents/a.spec.json": "{}" })).toMatch(/^agents\/a\.spec\.json: /)
    expect(await failure({ "tenants/acme/agents/a.spec.json": "{" })).toBe("tenants/acme/agents/a.spec.json: not JSON")
    const one = JSON.stringify(spec)
    expect(await failure({ "agents/a.spec.json": one, "agents/b.spec.json": one })).toBe(
      "two agents are called stock-assistant"
    )
    // A tenant's own does not replace a common one either.
    expect(await failure({ "agents/a.spec.json": one, "tenants/acme/agents/b.spec.json": one })).toBe(
      "two agents are called stock-assistant"
    )
    expect(await Effect.runPromise(loadSpecs(staticConfig({}), "acme"))).toEqual([])
  })
})

describe("where an agent's tools come from", () => {
  const local = Effect.runPromise(Effect.gen(function*() {
    return {
      databases: [yield* loadSource(dbCatalogRoot, "shop")],
      catalog: [yield* loadEntry(testCatalogRoot, "fake-kb")]
    }
  }))
  const agent = (tools: string[]) => Effect.runPromise(decodeSpec({ ...spec, id: "a", tools }))

  it("serves a lead only with its whole team", async () => {
    const of = (id: string, tools: string[], team?: string[]) =>
      Effect.runPromise(decodeSpec({ ...spec, id, tools, ...(team ? { team } : {}) }))
    const [writer, desk, above] = [
      await of("writer", []),
      await of("desk", [], ["writer"]),
      await of("above", [], ["desk"])
    ]
    const all = [writer, desk, above]
    expect(withWholeTeams(all, all).served.map((s) => s.id)).toEqual(["writer", "desk"])
    expect(withWholeTeams([desk], all)).toEqual({
      served: [],
      left: [{ agent: "desk", reason: "its team member writer is not served" }]
    })
  })

  it("says what to do when nothing offers a tool", async () => {
    const reasons = async (tool: string) => plan([await agent([tool])], [], await local).skipped.map((s) => s.reason)
    expect(await reasons("shop.refunds")).toEqual([
      `the tenant has no data source "shop": add it to the tenant's databases in scopes.json`
    ])
    expect(await reasons("kb.search")).toEqual([
      `kb.search of the catalog server "fake-kb" is not granted: grant it under Catalog`
    ])
    expect(await reasons("crm.find")).toEqual([`no API integration "crm" is saved: add it in the console under APIs`])
    expect(plan([await agent(["shop.refunds"])], [], await local, new Set(["shop"])).skipped).toEqual([{
      agent: "a",
      reason: `this worker's copy of "shop" differs from the control API's: run both from the same commit`
    }])
  })

  it("serves a tool only from the one source that offers it, and needs only the sources its agents use", async () => {
    const { databases: [shop] } = await local
    const offer = (kind: "database", id: string, tools: string[]): Offer => ({
      kind,
      id,
      version: `v-${id}`,
      tools: new Set(tools),
      source: shop!
    })
    const offers = [offer("database", "shop", ["shop.refunds"]), offer("database", "other", ["other.x"])]
    const served = plan([await agent(["shop.refunds"])], offers)
    expect(served.needed.map((o) => o.id)).toEqual(["shop"])
    const twice = plan([await agent(["shop.refunds"])], [...offers, offer("database", "copy", ["shop.refunds"])])
    expect(twice.skipped).toEqual([{
      agent: "a",
      reason: "shop.refunds is offered by both database shop and database copy"
    }])
  })

  it("serves again when another key is bound to a hosted server", async () => {
    const { catalog: [loaded] } = await local
    const ready = [await agent(["kb.search"])]
    const hosted = (keySecret: string): Offer => ({
      kind: "catalog",
      id: "fake-kb",
      version: loaded!.hash,
      tools: new Set(["kb.search"]),
      loaded: loaded!,
      url: "http://127.0.0.1:1/mcp",
      keySecret
    })
    expect(versionOf({ ready, needed: [hosted("kb-acme")] })).toBe(versionOf({ ready, needed: [hosted("kb-acme")] }))
    expect(versionOf({ ready, needed: [hosted("kb-acme")] })).not.toBe(
      versionOf({ ready, needed: [hosted("kb-acme-next")] })
    )
  })
})

describe("saved integrations", () => {
  it("serves an agent only when everything it names is there", async () => {
    const planned = () =>
      Effect.runPromise(Effect.gen(function*() {
        const stock = yield* decodeSpec(spec)
        const other = yield* decodeSpec({ ...spec, id: "other", tools: ["stock.deleteItem"] })
        return plan([stock, other], yield* apiOffers(yield* savedIntegrations(control())))
      }))
    expect((await planned()).skipped.map((s) => s.reason)).toEqual([
      `no API integration "stock" is saved: add it in the console under APIs`,
      `no API integration "stock" is saved: add it in the console under APIs`
    ])
    await addStock()
    const now = await planned()
    expect(now.ready.map((s) => s.id)).toEqual(["stock-assistant"])
    expect(now.skipped).toEqual([{ agent: "other", reason: `the integration "stock" does not offer stock.deleteItem` }])
    expect((await asCarol("/api/integrations/stock", "DELETE")).status).toBe(200)
  })

  it("stops sending a withdrawn key, and stops altogether when the integration is gone", async () => {
    await addStock()
    received.length = 0
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const saved = (yield* savedIntegrations(control())).get("stock")!
      const tools = yield* serveIntegration(saved, {
        ...control(),
        secrets: staticSecrets({ "api-acme-stock": [KEY] }),
        internalHosts: new Set(["127.0.0.1"])
      })
      const call = tools["stock.listItems"]!.impl({}, { runId: "r", tenant: "acme", idempotencyKey: "k" })
      const failure = Effect.map(Effect.flip(call), (e) => e.cause)

      expect(JSON.stringify(yield* call)).toContain("I-2")
      delete allowedHosts["api-acme-stock"]
      expect(yield* failure).toBe("no_key")
      allowedHosts["api-acme-stock"] = ["127.0.0.1"]
      yield* Effect.promise(() => asCarol("/api/integrations/stock", "DELETE"))
      expect(yield* failure).toBe("integration_changed")
    })))
    expect(received).toEqual([{ url: "/items", key: KEY }])
  })
})

describe("the worker", () => {
  let connection: Connection
  let temporal: { address: string; client: Client }
  let folder = ""
  beforeAll(async () => {
    connection = await Connection.connect({ address: server.address })
    temporal = { address: server.address, client: new Client({ connection }) }
    folder = await mkdtemp(join(tmpdir(), "specs-"))
    await writeFile(join(folder, "stock.spec.json"), JSON.stringify(spec))
    await writeFile(
      join(folder, "absent.spec.json"),
      JSON.stringify({ ...spec, id: "absent-assistant", tools: ["absent.list"] })
    )
    process.env.SECRET_API_ACME_STOCK = KEY
  }, 120_000)
  afterAll(async () => {
    delete process.env.SECRET_API_ACME_STOCK
    await rm(folder, { recursive: true, force: true })
    await connection?.close()
  })

  it("waits for the integration, then answers runs of the agents it can serve", async () => {
    received.length = 0
    prompts.length = 0
    const healthPort = await freePort()
    const probe = (path: string) => fetch(`http://127.0.0.1:${healthPort}${path}`)
    const env = {
      HEALTH_PORT: String(healthPort),
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "generic-worker-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      await new Promise((r) => setTimeout(r, 500))
      expect(await agents()).toEqual([])
      // Alive, and not ready: no agent can be served yet.
      expect((await probe("/livez")).status).toBe(200)
      expect((await probe("/readyz")).status).toBe(503)
      await addStock()
      await expect.poll(async () => (await agents()).map((a) => a.id), { timeout: 20_000 }).toEqual(["stock-assistant"])
      // Polling its queue and registered: ready.
      await expect.poll(async () => (await probe("/readyz")).status, { timeout: 20_000 }).toBe(200)
      expect(await (await probe("/readyz")).json())
        .toEqual({ ready: true, polling: true, temporal: true, settled: true, registered: 1, agents: 1 })
      const { specHash, integrations } = (await agents())[0]!

      const result = await temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "generic-worker-run",
        args: [{
          agentId: "stock-assistant",
          tenant: "acme",
          requester: "dave",
          input: { question: "What is out?" },
          jobVersion: "sha256:the-job",
          release: { id: "sha256:the-release", agent: specHash, integrations }
        }]
      })
      expect(result).toMatchObject({ status: "succeeded", output: { answer: "I-1 is out of stock" } })
      expect(received).toEqual([{ url: "/items", key: KEY }])
      // The run says which versions it used, and the agent's can be read back.
      const summary = (await Effect.runPromise(store.getRun(runId("generic-worker-run"))))!.summary
      expect(summary).toMatchObject({
        spec: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
        release: "sha256:the-release",
        job: "sha256:the-job",
        "integration.stock": expect.stringMatching(/^sha256:[0-9a-f]{64}$/)
      })
      expect((await audit("generic-worker-run")).filter((a) => a.step === "versions").map((a) => a.outcome))
        .toEqual([`release sha256:the-release job sha256:the-job integration.stock ${summary["integration.stock"]}`])
      expect(await versions()).toContainEqual(
        expect.objectContaining({ kind: "agent", hash: summary.spec, name: "stock-assistant" })
      )
      expect(await versions()).toContainEqual(
        expect.objectContaining({ kind: "integration", hash: summary["integration.stock"], name: "stock" })
      )
      expect(prompts.join()).toContain("I-2")
      expect(prompts.join()).not.toContain(KEY)
      expect((await audit("generic-worker-run")).map((a) => `${a.step} ${a.outcome}`)).toContain(
        "tool:stock.listItems ok"
      )

      // A release admitted for another agent, another API version or one more API: a worker that has it is looked for
      // during a minute, and nothing is asked or called.
      const asked = [prompts.length, received.length]
      const others = [
        { agent: "sha256:another", integrations },
        { agent: specHash, integrations: { stock: "sha256:older" } },
        { agent: specHash, integrations: { ...integrations, more: "sha256:more" } },
        { agent: specHash }
      ]
      await Promise.all(others.map(async (other, n) => {
        const refused = await temporal.client.workflow.execute("agentRun", {
          taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
          workflowId: `other-release-${n}`,
          args: [{
            agentId: "stock-assistant",
            tenant: "acme",
            requester: "dave",
            input: { question: "What is out?" },
            release: { id: "sha256:other", ...other }
          }]
        })
        expect(refused).toMatchObject({ status: "parked" })
        expect((await audit(`other-release-${n}`)).map((a) => `${a.step} ${a.outcome}`))
          .toContain("release parked")
      }))
      expect([prompts.length, received.length]).toEqual(asked)

      // The control API is away for a few seconds as a run ends: how it ended still arrives.
      const upsert = store.upsertRun
      let back = 0
      store.upsertRun = (r) =>
        r.status === "succeeded" && Date.now() < (back ||= Date.now() + 3_000)
          ? Effect.die(new Error("restarting"))
          : upsert(r)
      try {
        await temporal.client.workflow.execute("agentRun", {
          taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
          workflowId: "ended-during-an-outage",
          args: [{ agentId: "stock-assistant", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
        })
        expect((await Effect.runPromise(store.getRun(runId("ended-during-an-outage"))))?.status).toBe("succeeded")
      } finally {
        store.upsertRun = upsert
      }
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
    // Stopped: the probe port is closed with the rest.
    await expect(probe("/livez")).rejects.toThrow()
  }, 150_000)

  it("runs a workflow from code built ahead, with no workflow source read at start", async () => {
    // What an image does: the workflow's code is built at image time and the worker is only told where it is.
    const { code } = await bundleWorkflowCode({ workflowsPath })
    const bundle = join(folder, "workflow-bundle.js")
    await writeFile(bundle, code)
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "prebuilt-bundle-test",
      WORKFLOW_BUNDLE: bundle,
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      await expect.poll(async () => (await agents()).map((a) => a.id), { timeout: 20_000 }).toContain("stock-assistant")
      const result = await temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "prebuilt-bundle-run",
        args: [{ agentId: "stock-assistant", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
      })
      expect(result).toMatchObject({ status: "succeeded", output: { answer: "I-1 is out of stock" } })
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }

    // The file is what the worker uses: where there is none, it does not start (it does not fall back to the source).
    const missing = Effect.runFork(
      program.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({
            env: { ...env, TASK_QUEUE: "missing-bundle-test", WORKFLOW_BUNDLE: join(folder, "absent.js") }
          })
        )
      )
    )
    try {
      const exit = await Promise.race([
        Effect.runPromise(Fiber.await(missing)),
        new Promise<undefined>((r) => setTimeout(r, 30_000))
      ])
      expect(exit?._tag).toBe("Failure")
    } finally {
      await Effect.runPromise(Fiber.interrupt(missing))
    }
  }, 90_000)

  it("does not say that it is settled while a source of its tools cannot be served", async () => {
    const now = new Date().toISOString()
    const { hash } = await Effect.runPromise(loadEntry(testCatalogRoot, "fake-kb"))
    const granted = { tenant: acme, serverId: "fake-kb", revision: 1 }
    await Effect.runPromise(store.putGrant({
      ...{ ...granted, entryHash: hash, tools: ["kb.search"], reason: "r", grantedBy: "carol", grantedAt: now },
      ...{ desired: "installed", phase: "pending", steps: [], updatedAt: now }
    }))
    const kb = { revision: 1, phase: "ready" as const, steps: [], url: "http://127.0.0.1:1/mcp", healthy: true }
    await Effect.runPromise(store.putToolHost({ tenant: acme, host: "host-a", servers: { "fake-kb": kb } }))
    const own = await mkdtemp(join(tmpdir(), "specs-"))
    for (const [id, tools] of [["no-tools", []], ["kb-reader", ["kb.search"]]] as const) {
      await writeFile(join(own, `${id}.spec.json`), JSON.stringify({ ...spec, id, tools }))
    }
    const healthPort = await freePort()
    // Without MCP_OIDC_ISSUER nobody gives it the token that this server asks for.
    const env = {
      ...{ TEMPORAL_ADDRESS: temporal.address, TASK_QUEUE: "unsettled-test", HEALTH_PORT: String(healthPort) },
      ...{ CONTROL_API_URL: apiUrl, INGEST_TOKEN: "ingest", AGENTS_DIR: own, CATALOG_DIR: testCatalogRoot }
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      const status = () => fetch(`http://127.0.0.1:${healthPort}/readyz`).then((r) => r.json(), () => undefined)
      await expect.poll(status, { timeout: 20_000 }).toMatchObject({ ready: true, agents: 1, settled: false })
      // Nobody grants it any more: its agent is left out for good, and not tried again.
      await Effect.runPromise(store.deleteGrant(granted))
      await expect.poll(status, { timeout: 20_000 }).toMatchObject({ ready: true, agents: 1, settled: true })
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
      await rm(own, { recursive: true, force: true })
    }
  }, 60_000)

  it("picks up an agent made in the console while it runs, and drops it once deleted", async () => {
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "console-agent-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const ids = async () => (await agents()).map((a) => a.id).sort()
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      await expect.poll(ids, { timeout: 20_000 }).toContain("stock-assistant")
      const made = { ...spec, id: "made-here", name: "Made here" }
      expect((await asCarol("/api/definitions/agents", "POST", made)).status).toBe(200)
      await expect.poll(ids, { timeout: 30_000 }).toContain("made-here")
      const result = await temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "console-agent-run",
        args: [{ agentId: "made-here", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
      })
      expect(result).toMatchObject({ status: "succeeded", output: { answer: "I-1 is out of stock" } })

      expect((await asCarol("/api/definitions/agents/made-here", "DELETE")).status).toBe(200)
      // Longer than one look, so the worker has had the chance to register it again.
      await new Promise((r) => setTimeout(r, 7_000))
      expect(await ids()).not.toContain("made-here")
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  }, 90_000)
  it("picks up an agent file added while it runs, and serves the last good set while a file is broken", async () => {
    const own = await mkdtemp(join(tmpdir(), "specs-live-"))
    await writeFile(join(own, "stock.spec.json"), JSON.stringify(spec))
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "file-agent-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: own,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const ids = async () => (await agents()).map((a) => a.id).sort()
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    const ask = (workflowId: string) =>
      temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId,
        args: [{ agentId: "from-a-file", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
      })
    try {
      await expect.poll(ids, { timeout: 20_000 }).toContain("stock-assistant")
      await writeFile(join(own, "added.spec.json"), JSON.stringify({ ...spec, id: "from-a-file", name: "From a file" }))
      await expect.poll(ids, { timeout: 30_000 }).toContain("from-a-file")
      expect(await ask("file-agent-run")).toMatchObject({ status: "succeeded" })
      // Half saved: the worker keeps what it had rather than stopping or dropping agents.
      await writeFile(join(own, "half.spec.json"), "{ \"id\": ")
      await new Promise((r) => setTimeout(r, 7_000))
      expect(await ask("file-agent-run-2")).toMatchObject({ status: "succeeded" })
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
      await rm(own, { recursive: true, force: true })
    }
  }, 120_000)

  it("serves the common agents and its tenant's own, with the tenant's own skill, and no other tenant's", async () => {
    const content = await mkdtemp(join(tmpdir(), "content-"))
    const put = async (path: string, text: string) => {
      await mkdir(join(content, path, ".."), { recursive: true })
      await writeFile(join(content, path), text)
    }
    const agent = (id: string, more: object = {}) => JSON.stringify({ ...spec, id, name: id, ...more })
    const { id, description, text } = houseStyle
    await put("agents/for-all.spec.json", agent("for-all"))
    await put("tenants/acme/agents/for-acme.spec.json", agent("for-acme", { skills: [id] }))
    await put(`tenants/acme/skills/${id}/SKILL.md`, `---\nname: ${id}\ndescription: ${description}\n---\n${text}\n`)
    await put("tenants/globex/agents/for-globex.spec.json", agent("for-globex"))
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "tenant-content-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      TENANT: "acme",
      AGENTS_DIR: join(content, "agents"),
      TENANTS_DIR: join(content, "tenants"),
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const ids = async () => (await agents()).map((a) => a.id).filter((a) => a.startsWith("for-")).sort()
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      await expect.poll(ids, { timeout: 20_000 }).toEqual(["for-acme", "for-all"])
      const result = await temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "own-agent-run",
        args: [{ agentId: "for-acme", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
      })
      expect(result).toMatchObject({ status: "succeeded" })
      // One more of its own, added while it runs, as with a common one.
      await put("tenants/acme/agents/later.spec.json", agent("for-acme-later"))
      await expect.poll(ids, { timeout: 30_000 }).toEqual(["for-acme", "for-acme-later", "for-all"])
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
      await rm(content, { recursive: true, force: true })
    }
  }, 90_000)

  it("finishes a run that is under way when it starts again for a new agent", async () => {
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "restart-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      prompts.length = 0
      const run = temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "restart-run",
        args: [{ agentId: "stock-assistant", tenant: "acme", requester: "dave", input: { question: "take your time" } }]
      })
      await expect.poll(() => prompts.length, { timeout: 20_000 }).toBe(1)
      const made = { ...spec, id: "added-meanwhile", name: "Added meanwhile" }
      expect((await asCarol("/api/definitions/agents", "POST", made)).status).toBe(200)

      expect(await run).toMatchObject({ status: "succeeded", output: { answer: "I-1 is out of stock" } })
      // Two steps, two calls: the one under way when the worker stopped was not asked again.
      expect(prompts.length).toBe(2)
      await expect.poll(async () => (await agents()).map((a) => a.id), { timeout: 30_000 }).toContain("added-meanwhile")
      expect((await asCarol("/api/definitions/agents/added-meanwhile", "DELETE")).status).toBe(200)
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  }, 90_000)
  it("has a box run each model step when BOX_URL is set, and runs none itself", async () => {
    let steps = 0
    const gateway = routingGateway("ollama", { ollama: openAICompatGateway({ baseUrl: `${modelUrl}/v1` }) })
    const box = boxServer((body, signal) => {
      steps++
      return Effect.runPromise(reply(body).pipe(Effect.provideService(ModelGateway, gateway)), { signal })
    })
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "box-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      BOX_URL: await listen(box),
      // The worker's own way to the model leads nowhere.
      OLLAMA_URL: "http://127.0.0.1:1"
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    const ask = (workflowId: string) =>
      temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId,
        args: [{ agentId: "stock-assistant", tenant: "acme", requester: "dave", input: { question: "What is out?" } }]
      })
    try {
      received.length = 0
      expect(await ask("box-run")).toMatchObject({ status: "succeeded", output: { answer: "I-1 is out of stock" } })
      expect(steps).toBe(2)
      // The worker still makes the call to the API itself, with a key the box never saw.
      expect(received).toEqual([{ url: "/items", key: KEY }])

      // Without the box nothing is decided, so nothing is called.
      box.close()
      box.closeAllConnections()
      received.length = 0
      expect(await ask("no-box-run")).toMatchObject({ status: "parked" })
      expect(received).toEqual([])
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
      box.close()
    }
  }, 90_000)
  it("makes no more calls at once than WORKER_STEPS says, and refuses a number that is none", async () => {
    let open = 0
    let most = 0
    const counting = createServer((_, response) => {
      most = Math.max(most, ++open)
      setTimeout(() => {
        open--
        response.setHeader("content-type", "application/json")
        response.end(JSON.stringify({
          choices: [{
            finish_reason: "tool_calls",
            message: {
              content: "",
              tool_calls: [{ function: { name: "finish_run", arguments: JSON.stringify({ answer: "done" }) } }]
            }
          }]
        }))
      }, 300)
    })
    const specs = await mkdtemp(join(tmpdir(), "steps-"))
    await writeFile(join(specs, "clerk.spec.json"), JSON.stringify({ ...spec, id: "steps-clerk", tools: [] }))
    const env = (WORKER_STEPS: string) => ({
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "steps-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: specs,
      WORKER_STEPS
    })
    const withEnv = (settings: Record<string, string>) =>
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: settings })))
    for (const wrong of ["0", "1.5"]) {
      expect(await Effect.runPromise(Effect.flip(withEnv(env(wrong))))).toMatchObject({
        message: "WORKER_STEPS must be a whole number, 1 or more"
      })
    }
    const worker = Effect.runFork(withEnv({ ...env("2"), OLLAMA_URL: await listen(counting) }))
    try {
      const runs = await Promise.all([1, 2, 3, 4, 5, 6].map((n) =>
        temporal.client.workflow.execute("agentRun", {
          taskQueue: tenantQueue("steps-test", "acme"),
          workflowId: `steps-run-${n}`,
          args: [{ agentId: "steps-clerk", tenant: "acme", requester: "dave", input: { question: "how many" } }]
        })
      ))
      expect(runs.map((r) => (r as { status: string }).status)).toEqual(runs.map(() => "succeeded"))
      expect(most).toBe(2)
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
      counting.close()
      await rm(specs, { recursive: true, force: true })
    }
  }, 90_000)
  it("stops a run whose API changed while it was under way, before anything is called", async () => {
    const env = {
      TEMPORAL_ADDRESS: temporal.address,
      TASK_QUEUE: "changed-test",
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: "ingest",
      AGENTS_DIR: folder,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: modelUrl
    }
    const worker = Effect.runFork(
      program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
    )
    try {
      prompts.length = 0
      received.length = 0
      const run = temporal.client.workflow.execute("agentRun", {
        taskQueue: tenantQueue(env.TASK_QUEUE, "acme"),
        workflowId: "changed-run",
        args: [{ agentId: "stock-assistant", tenant: "acme", requester: "dave", input: { question: "take your time" } }]
      })
      await expect.poll(() => prompts.length, { timeout: 20_000 }).toBe(1)
      // Changed in place, as the console does, without the API's document.
      const changed = await asCarol("/api/integrations/stock", "PUT", {
        id: "stock",
        baseUrl: upstreamUrl,
        operations: [{ id: "listItems", description: "Items, described differently", classification: "internal" }],
        subscription: { header: "x-stock-key", secret: "api-acme-stock" }
      })
      expect(changed.status).toBe(200)

      expect(await run).toMatchObject({ status: "parked" })
      expect(received).toEqual([])
      expect((await audit("changed-run")).map((a) => `${a.step} ${a.outcome}`))
        .toContain("definitions_changed parked")
    } finally {
      await Effect.runPromise(Fiber.interrupt(worker))
    }
  }, 90_000)
})
