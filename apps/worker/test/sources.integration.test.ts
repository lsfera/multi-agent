// The customer's own data without code: the generic worker serves the shop database of db-catalog/, with a login per
// job, a hosted MCP server granted in the console, and a skill of skills/. The control API on a real Postgres, the worker on a real Temporal
// server, the shop database seeded as docs/database.md says, the MCP server a real one over HTTP. Only the model is
// scripted. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalogRoot } from "@agent-platform/arc-db"
import { INPUT_SCHEMA, serveHttp } from "@agent-platform/arc-mcp/testing"
import { canonicalHash } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  loadDataSources,
  loadPluginCatalog,
  loadSkillCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail,
  type Scopes
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { program } from "../src/program"

const TASK_QUEUE = "sources-test"
const repo = (path: string) => new URL(`../../../${path}`, import.meta.url)

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const SKILL_TEXT = "Always name the oldest ticket first."
/** What the model was told on each step of the agent with a skill. */
const told: string[] = []

// Answers as an OpenAI-compatible model would. The staff agent looks at the open tickets, then the refunds, then
// answers; the knowledge base agent searches once, then answers.
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const steps = user.match(/^\d+\. /gm)?.length ?? 0
    if (system.includes("Your skills:")) told.push(system)
    const [name, args]: [string, Record<string, unknown>] = system.includes("Your skills:")
      ? steps === 0
        // The first skill the prompt lists.
        ? ["read_skill", { id: /\nYour skills:\n- ([a-z0-9-]+):/.exec(system)![1] }]
        : ["finish_run", { answer: system.includes(SKILL_TEXT) ? "read it" : "did not" }]
      : system.includes("Search the knowledge base")
      ? steps === 0 ? ["hosted-kb__search", { query: "billing" }] : ["finish_run", { answer: "See A-1" }]
      : steps === 0
      ? ["shop__open_tickets", { customerId: "C-1" }]
      : steps === 1
      ? ["shop__refunds", { customerId: "C-1" }]
      : ["finish_run", { answer: "Looked at tickets and refunds" }]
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

// A hosted catalog entry: someone else runs the server, the entry gives its address and the key it takes.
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
const hostedEntry = (url: string) => ({
  id: "hosted-kb",
  title: "Hosted knowledge base",
  publisher: "Test",
  description: "Searches articles",
  license: "MIT",
  source: { kind: "manual" },
  version: "1.0.0",
  hosted: { url, key: { slot: "mcp.hosted-kb.key", defaultName: "hosted-kb-acme", description: "Its API key" } },
  assessment: ["Reads articles only."]
})

const kbAgent = {
  id: "kb-helper",
  name: "Knowledge base helper",
  description: "Finds articles",
  riskTier: "standard",
  instructions: "Search the knowledge base for the question and name the articles found.",
  tools: ["hosted-kb.search"],
  output: { answer: { type: "string", description: "The articles" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

const skilledAgent = {
  id: "ticket-helper",
  name: "Ticket helper",
  description: "Answers about tickets",
  riskTier: "standard",
  instructions: "Answer the question about tickets.",
  tools: [],
  skills: ["ticket-answers"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

const auth = new DevAuthenticator("test", demoUsers)
const scopes: Scopes = {
  levels: ["organization", "tenant", "job"],
  organization: {},
  tenants: {
    acme: {
      teams: [],
      secrets: ["db-acme-staff", "db-acme-billing", "hosted-kb-acme"],
      databases: ["shop"],
      skills: ["ticket-answers"]
    }
  }
}
const secretEnv = ["SECRET_DB_ACME_STAFF", "SECRET_DB_ACME_BILLING", "SECRET_HOSTED_KB_ACME"]

let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let connection: Connection
let kb: Awaited<ReturnType<typeof serveHttp>>
let agents = ""
let catalog = ""
let skills = ""
/** What the API holds of skills/: replaced to stand for a restart after an edit. */
let skillCatalog: Awaited<ReturnType<typeof loaded>>
const loaded = () => Effect.runPromise(loadSkillCatalog(skills))
const writeSkill = (id: string, text: string) =>
  mkdir(join(skills, id), { recursive: true }).then(() =>
    writeFile(
      join(skills, id, "SKILL.md"),
      `---\nname: ${id}\ndescription: How to answer about tickets\n---\n${text}\n`
    )
  )
let worker: Fiber.Fiber<unknown, unknown>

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
const jobOf = async (id: string) => (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === id)

/** Admits the release in force once a worker serves it, as a manager would after waiting a moment. */
const admit = async (id: string) => {
  await expect.poll(async () => {
    const job = await jobOf(id)
    const body = { release: job.release, view: ["operator"], edit: [], run: ["operator"] }
    return (await call("mia", "POST", `/api/jobs/${id}/admit`, body)).status
  }, { timeout: 60_000, interval: 500 }).toBe(200)
}

/** Runs a job to its end and gives back what the run recorded. */
const runJob = async (id: string): Promise<RunDetail> => {
  const { runId } = await ok("dave", "POST", `/api/jobs/${id}/run`, {})
  await expect.poll(async () => (await call("dave", "GET", `/api/runs/${runId}`)).body.run?.status, {
    timeout: 60_000
  }).toBe("succeeded")
  return ok("dave", "GET", `/api/runs/${runId}`)
}
const resultOf = (d: RunDetail, tool: string) => d.events.find((e) => e.kind === "tool_result" && e.tool === tool)

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  await postgres.psql(await readFile(repo("db-catalog/shop/seed.sql"), "utf8"), {
    SHOP_STAFF_PASSWORD: "staff-pw",
    SHOP_BILLING_PASSWORD: "billing-pw"
  })
  // The worker reads secrets as it always does: from SECRET_<NAME>.
  process.env.SECRET_DB_ACME_STAFF = postgres.url("shop", "shop_staff", "staff-pw")
  process.env.SECRET_DB_ACME_BILLING = postgres.url("shop", "shop_billing", "billing-pw")
  process.env.SECRET_HOSTED_KB_ACME = "the-key"

  kb = await serveHttp({ token: "the-key" })
  catalog = await mkdtemp(join(tmpdir(), "hosted-catalog-"))
  await mkdir(join(catalog, "hosted-kb"))
  await writeFile(join(catalog, "hosted-kb", "entry.json"), JSON.stringify(hostedEntry(kb.url)))
  await writeFile(join(catalog, "hosted-kb", "manifest.json"), JSON.stringify(manifest))
  // The staff agent as it ships, on the scripted model.
  agents = await mkdtemp(join(tmpdir(), "staff-specs-"))
  const staff = JSON.parse(await readFile(repo("tenants/acme/agents/staff-assistant.spec.json"), "utf8"))
  await writeFile(
    join(agents, "staff-assistant.spec.json"),
    JSON.stringify({ ...staff, model: { provider: "ollama", id: "stand-in" } })
  )

  skills = await mkdtemp(join(tmpdir(), "skills-"))
  await writeSkill("ticket-answers", SKILL_TEXT)
  // In the folder, and listed for no tenant.
  await writeSkill("other-tenants", "Not for acme.")
  skillCatalog = await loaded()

  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  const jobs = await Promise.all(
    ["staff-customer-check", "staff-refund-review"].map(async (id) =>
      Effect.runPromise(decodeJob(JSON.parse(await readFile(repo(`tenants/acme/jobs/${id}.job.json`), "utf8"))))
    )
  )
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    scopes,
    jobs,
    skills: { list: () => skillCatalog.list(), ownOf: () => [] },
    dataSources: await Effect.runPromise(loadDataSources(dbCatalogRoot)),
    plugins: await Effect.runPromise(loadPluginCatalog(catalog, staticSecrets({ "hosted-kb-acme": ["the-key"] })))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  connection = await Connection.connect({ address: temporal.address })
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: agents,
    CATALOG_DIR: catalog,
    SKILLS_DIR: skills,
    // The test database speaks plain text on this machine.
    DB_ALLOW_PLAINTEXT: "on",
    OLLAMA_URL: await listen(model)
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )

  // The tenant admin binds the shared login and the server's key; a manager gives the refund job the billing login.
  const bind = (who: string, level: string, scopeId: string, slot: string, secret: string, allowOverride: boolean) =>
    ok(who, "PUT", "/api/config/bindings", { level, scopeId, slot, secret, allowOverride })
  await bind("carol", "tenant", "", "db.shop.url", "db-acme-staff", true)
  await bind("mia", "job", "staff-refund-review", "db.shop.url", "db-acme-billing", false)
  await bind("carol", "tenant", "", "mcp.hosted-kb.key", "hosted-kb-acme", false)
}, 240_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  api?.close()
  model.close()
  await kb?.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  for (const name of secretEnv) delete process.env[name]
  await Promise.all([agents, catalog, skills].filter(Boolean).map((d) => rm(d, { recursive: true, force: true })))
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 60_000)

describe("a data source of db-catalog", () => {
  it("is offered to agents with where it comes from, and is part of the release", async () => {
    const view = await ok("carol", "GET", "/api/definitions")
    expect(view.tools.filter((t: { source: string }) => t.source === "database")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "shop.refunds", sourceId: "shop" }),
        expect.objectContaining({ name: "shop.open_tickets", sourceId: "shop" })
      ])
    )
    await admit("staff-customer-check")
    const { admission } = await jobOf("staff-customer-check")
    expect(admission.status).toBe("admitted")
    // The admitted version of the source is kept, and is its queries as reviewed.
    const hash = admission.versions.integrations.shop
    const kept = await ok("mia", "GET", `/api/definitions/versions/data_source/${encodeURIComponent(hash)}`)
    expect(JSON.stringify(kept)).toContain("agent.refunds")
  }, 90_000)

  it("is read with the tenant's login, which may not see refunds", async () => {
    const done = await runJob("staff-customer-check")
    expect(resultOf(done, "shop.open_tickets")).toMatchObject({
      ok: true,
      result: { tickets: [expect.objectContaining({ ticketId: expect.any(String) })] }
    })
    expect(resultOf(done, "shop.refunds")).toMatchObject({ ok: false, problem: "the tool call failed: not permitted" })
  }, 90_000)

  it("is read with a job's own login when it has one", async () => {
    await admit("staff-refund-review")
    const done = await runJob("staff-refund-review")
    expect(resultOf(done, "shop.refunds")).toMatchObject({
      ok: true,
      result: { refunds: [expect.objectContaining({ refundId: expect.any(String) })] }
    })
  }, 90_000)
})

describe("a hosted catalog server", () => {
  it("is ready once granted, serves an agent made in the console, and leaves its release when removed", async () => {
    const [plugin] = await ok("carol", "GET", "/api/plugins")
    expect(plugin).toMatchObject({ id: "hosted-kb", hosted: { url: kb.url } })
    // Down when it is granted: the worker serves it all the same, and its calls fail until it answers.
    kb.cut(true)
    await ok("carol", "POST", "/api/plugins/hosted-kb/grant", {
      entryHash: plugin.hash,
      tools: ["hosted-kb.search"],
      reason: "the support team searches it"
    })
    expect((await ok("carol", "GET", "/api/plugins"))[0].grant).toMatchObject({ phase: "ready", url: kb.url })
    const tools = (await ok("carol", "GET", "/api/definitions")).tools
    expect(tools).toContainEqual(expect.objectContaining({ name: "hosted-kb.search", source: "catalog" }))

    await ok("carol", "POST", "/api/definitions/agents", kbAgent)
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: "kb-check",
      name: "Search the knowledge base",
      agentId: kbAgent.id,
      input: { question: "billing" },
      manual: true
    })
    await admit("kb-check")
    expect((await jobOf("kb-check")).admission.versions.integrations).toEqual({ "hosted-kb": plugin.hash })
    // The other agents are served meanwhile.
    expect(resultOf(await runJob("staff-customer-check"), "shop.open_tickets")).toMatchObject({ ok: true })
    expect(resultOf(await runJob("kb-check"), "hosted-kb.search")).toMatchObject({ ok: false })
    kb.cut(false)
    const done = await runJob("kb-check")
    expect(resultOf(done, "hosted-kb.search")).toMatchObject({
      ok: true,
      result: { articles: [{ articleId: "A-1", title: "billing" }] }
    })

    // Removed: nothing waits on an installer, and the job is another release until it is admitted again.
    await ok("carol", "DELETE", "/api/plugins/hosted-kb/grant")
    expect((await ok("carol", "GET", "/api/plugins"))[0].grant).toBeUndefined()
    expect((await jobOf("kb-check")).admission.status).toBe("stale")
  }, 180_000)
})

describe("a skill of skills/", () => {
  it("is named to the model, followed only once read, and is part of the release", async () => {
    const refused = await call("carol", "POST", "/api/definitions/agents", {
      ...skilledAgent,
      skills: ["other-tenants"]
    })
    expect(refused).toMatchObject({ status: 400 })
    expect(JSON.stringify(refused.body)).toContain("not one of this tenant's skills")

    await ok("carol", "POST", "/api/definitions/agents", skilledAgent)
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: "ticket-answer",
      name: "Answer about tickets",
      agentId: skilledAgent.id,
      input: { question: "oldest?" },
      manual: true
    })
    await admit("ticket-answer")
    const { admission } = await jobOf("ticket-answer")
    const hash = admission.versions.integrations["skill:ticket-answers"]
    const kept = await ok("mia", "GET", `/api/definitions/versions/skill/${encodeURIComponent(hash)}`)
    expect(JSON.stringify(kept)).toContain(SKILL_TEXT)

    const done = await runJob("ticket-answer")
    expect(told[0]).toContain("ticket-answers: How to answer about tickets")
    expect(told[0]).not.toContain(SKILL_TEXT)
    expect(told[0]).toContain(`This run started on ${done.run.startedAt.slice(0, 10)}`)
    expect(told[1]).toContain(SKILL_TEXT)
    expect(resultOf(done, "read_skill")).toMatchObject({ ok: true, result: { loaded: "ticket-answers" } })

    // Edited and the API started again: another release, until a manager admits it.
    await writeSkill("ticket-answers", "Name the newest ticket first.")
    skillCatalog = await loaded()
    expect((await jobOf("ticket-answer")).admission.status).toBe("stale")
  }, 180_000)

  it("written in the console reaches the worker with no restart, and each edit is admitted again", async () => {
    const tone = { id: "desk-tone", description: "How to sign an answer", text: "Sign as the support desk." }
    await ok("carol", "POST", "/api/definitions/skills", tone)
    await ok("carol", "POST", "/api/definitions/agents", { ...skilledAgent, id: "signer", skills: [tone.id] })
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: "signed-answer",
      name: "A signed answer",
      agentId: "signer",
      input: { question: "who?" },
      manual: true
    })
    await admit("signed-answer")
    told.length = 0
    await runJob("signed-answer")
    expect(told[0]).not.toContain(tone.text)
    expect(told[1]).toContain(tone.text)

    await ok("carol", "PUT", `/api/definitions/skills/${tone.id}`, { ...tone, text: "Sign with your name." })
    expect((await jobOf("signed-answer")).admission.status).toBe("stale")
    await admit("signed-answer")
    told.length = 0
    await runJob("signed-answer")
    expect(told[1]).toContain("Sign with your name.")
  }, 180_000)
})
