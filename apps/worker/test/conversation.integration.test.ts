// A conversation and its run record, end to end: the control API on a real Postgres, the generic worker on a real
// Temporal server, set up through the console's own routes. The travel chat demo runs here as it ships: its API, its
// agent file and its integration. Only the model is scripted, and nothing outside the machine is called. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import { tenantQueue } from "@agent-platform/arc-runtime"
import {
  createApp,
  createHookApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  poolQueryable,
  PostgresStore,
  type RunDetail,
  type Scopes
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { travelApi } from "@agent-platform/travel-example"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { createHmac } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

const TASK_QUEUE = "conversation-test"

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const received: string[] = []
const upstream = createServer((request, response) => {
  received.push(request.url ?? "")
  response.end(JSON.stringify([{ id: "I-1", count: 0 }]))
})

const travel = travelApi()
let travelUrl = ""

/** What a tool answered at a step, read back from the prompt as a model reads it. */
const resultAt = (user: string, step: number) => {
  const found = new RegExp(`kind="tool_result" step="${step}">(.*?)</untrusted_data>`).exec(user)
  return JSON.parse((JSON.parse(found![1]!) as { text: string }).text)
}

/** The travel demo as a model that follows its instructions would carry it out, one step at a time. */
const planTrip = (user: string): [string, Record<string, unknown>] => {
  const note = { note_to_self: "as instructed" }
  switch (user.match(/^\d+\. /gm)?.length ?? 0) {
    case 0:
      return ["travel__listEvents", { ...note, city: "Melbourne", month: 4 }]
    case 1: {
      const names = resultAt(user, 1).events.map((e: { name: string }) => e.name).join(" or ")
      return ["ask_user", { ...note, message: `${names}? And where do you fly from?` }]
    }
    case 2:
      return ["travel__searchFlights", { ...note, from: "Sydney", to: "Melbourne", date: "2027-04-08" }]
    case 3:
      return ["ask_user", { ...note, message: "Which flight, and whose name goes on the invoice?" }]
    case 4: {
      const { flights } = resultAt(user, 3)
      const chosen = user.includes("business one") ? flights[2] : flights[0]
      const invoice = { flightId: chosen.id, amount: chosen.price, travellerName: "Dave Demo" }
      return ["travel__createInvoice", { ...note, ...invoice }]
    }
    case 5:
      return ["ask_user", { ...note, message: `Your invoice: ${resultAt(user, 5).url}` }]
    default:
      return ["finish_run", { answer: "Booked", invoiceUrl: resultAt(user, 5).url }]
  }
}

/** The booking agent: books what the paid Checkout Session names, then reports. */
const bookPaid = (user: string): [string, Record<string, unknown>] => {
  const booked = /kind="tool_result" step="1">(.*?)<\/untrusted_data>/.exec(user)
  if (booked) {
    const { bookingId } = JSON.parse((JSON.parse(booked[1]!) as { text: string }).text)
    return ["finish_run", { answer: "Booked", bookingId }]
  }
  const paid = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
  return ["travel__confirmBooking", { flightId: paid.client_reference_id, paymentId: paid.id }]
}

/** While set, the model's next answer waits for it. */
let held: Promise<void> | undefined
let reached = () => {}

// Answers as an OpenAI-compatible model would. For stock it asks which shelf, looks once told, then reports.
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", async () => {
    if (held) {
      reached()
      await held
    }
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const [name, args] = system.includes("plan a trip")
      ? planTrip(user)
      : system.includes("A payment page for a flight was paid")
      ? bookPaid(user)
      // Told to, it looks at the shelves first: a call no run of the earlier version made.
      : system.includes("Check the shelves") && user.includes("<user_message step=") && !user.includes("tool_result")
      ? ["shelves__listShelves", {}]
      : user.includes(`kind="tool_result"`)
      ? ["finish_run", { answer: "I-1 is out of stock" }]
      : user.includes("<user_message step=")
      ? ["stock__listItems", {}]
      : ["ask_user", { note_to_self: "the shelf is not said", message: "Which shelf?" }]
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

const spec = {
  id: "stock-clerk",
  name: "Stock clerk",
  description: "Talks about stock",
  riskTier: "standard",
  instructions: "Help the person find what is out of stock.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 6, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" },
  conversation: true
}

const auth = new DevAuthenticator("test", demoUsers)

let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let store: PostgresStore
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let client: Client
let connection: Connection
let controller: Awaited<ReturnType<typeof createTemporalController>>
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], hookSecrets: ["hook-acme-stripe"] } }
}
let folder = ""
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
const detail = (runId: string, who = "dave"): Promise<RunDetail> => ok(who, "GET", `/api/runs/${runId}`)
const until = (runId: string, status: string) =>
  expect.poll(async () => (await call("dave", "GET", `/api/runs/${runId}`)).body.run?.status, { timeout: 30_000 })
    .toBe(status)
const kinds = (d: RunDetail) => d.events.map((e) => e.kind === "message" ? `message:${e.from}` : e.kind)

/** A run started outside a job, for what a job's routes give no way to set. */
const startDirect = (workflowId: string, extra: Record<string, unknown> = {}) =>
  client.workflow.start("agentRun", {
    taskQueue: tenantQueue(TASK_QUEUE, "acme"),
    workflowId,
    args: [{
      agentId: spec.id,
      tenant: "acme",
      requester: "dave",
      input: { message: "What is out?" },
      ...extra
    }]
  })

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  const upstreamUrl = await listen(upstream)
  const modelUrl = await listen(model)
  controller = await createTemporalController(temporal.address, TASK_QUEUE)
  app = createApp({ store, auth, devAuth: auth, controller, ingestToken: "ingest", scopes })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection })
  folder = await mkdtemp(join(tmpdir(), "no-specs-"))
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: folder,
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: modelUrl
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )

  // As the console does it: an API, an agent that talks, a job for it, admitted by a manager.
  await ok("carol", "POST", "/api/integrations", {
    id: "stock",
    baseUrl: upstreamUrl,
    document: {
      openapi: "3.0.0",
      info: { title: "Stock" },
      paths: { "/items": { get: { operationId: "listItems" } } }
    },
    operations: [{ id: "listItems", description: "Items and their counts", classification: "internal" }]
  })
  await ok("carol", "POST", "/api/definitions/agents", spec)
  // The worker picks the agent up on its own.
  for (let n = 0; !(await ok("carol", "GET", "/api/definitions")).agents[0]?.ready; n++) {
    if (n === 600) throw new Error("the worker did not pick up the agent")
    await new Promise((r) => setTimeout(r, 100))
  }
  await ok("carol", "POST", "/api/definitions/jobs", {
    id: "stock-chat",
    name: "Ask about stock",
    agentId: spec.id,
    input: {},
    manual: true
  })
  const [job] = await ok("mia", "GET", "/api/jobs")
  await ok("mia", "POST", "/api/jobs/stock-chat/admit", {
    release: job.release,
    view: ["operator"],
    edit: [],
    run: ["operator"]
  })
}, 240_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  api?.close()
  upstream.close()
  model.close()
  travel.server.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  await rm(folder, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 60_000)

describe("a conversation", () => {
  it("asks, is answered by whoever started it, calls the tool, and records every step", async () => {
    const [job] = await ok("dave", "GET", "/api/jobs")
    expect(job.chat).toBe(true)
    expect((await call("dave", "POST", "/api/jobs/stock-chat/run", {})).status).toBe(400)
    const { runId } = await ok("dave", "POST", "/api/jobs/stock-chat/run", { message: "What is out?" })

    await until(runId, "waiting_input")
    const asked = await detail(runId)
    expect(kinds(asked)).toEqual(["input", "model", "message:agent"])
    const question = asked.reply!.question!
    const first = asked.events.find((e) => e.kind === "model")!
    expect(first.calls).toHaveLength(1)
    expect(first.calls[0]!.system).toContain("You are talking with a person")
    expect(first.calls[0]!.user).toContain("What is out?")
    expect(first.calls[0]!.response).toMatchObject({
      call: { name: "ask_user", input: { message: "Which shelf?" } },
      usage: { inputTokens: 11, outputTokens: 3 }
    })
    expect(received).toEqual([])

    // Whoever may see the run sees all of it; only the person who started it speaks in it.
    expect((await detail(runId, "alice")).events).toHaveLength(3)
    expect((await detail(runId, "alice")).reply).toBeUndefined()
    expect((await call("zed", "GET", `/api/runs/${runId}`)).status).toBe(404)
    for (const who of ["alice", "bob", "carol"]) {
      expect((await call(who, "POST", `/api/runs/${runId}/messages`, { text: "B", question })).status).toBe(403)
      expect((await call(who, "POST", `/api/runs/${runId}/end`)).status).toBe(403)
    }
    expect((await call("dave", "POST", `/api/runs/${runId}/messages`, { text: "B", question: question + 1 })).status)
      .toBe(409)

    await ok("dave", "POST", `/api/runs/${runId}/messages`, { text: "Shelf B", question })
    await until(runId, "succeeded")
    const done = await detail(runId)
    expect(kinds(done)).toEqual([
      "input",
      "model",
      "message:agent",
      "message:user",
      "model",
      "policy",
      "tool_call",
      "tool_result",
      "model"
    ])
    expect(done.events.find((e) => e.kind === "tool_result")).toMatchObject({
      ok: true,
      tool: "stock.listItems",
      result: expect.anything()
    })
    expect(JSON.stringify(done.events)).toContain("Shelf B")
    expect(done.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("message.received dave")
    expect(received).toEqual(["/items"])
    expect((await call("dave", "POST", `/api/runs/${runId}/messages`, { text: "B", question })).status).toBe(409)
    await keepHistory(client, runId, "chat-asks-and-is-answered")
  }, 90_000)

  it("can be ended by the person who started it", async () => {
    const { runId } = await ok("dave", "POST", "/api/jobs/stock-chat/run", { message: "What is out?" })
    await until(runId, "waiting_input")
    await ok("dave", "POST", `/api/runs/${runId}/end`)
    await until(runId, "cancelled")
    expect((await detail(runId)).audit.map((a) => `${a.step} ${a.outcome}`)).toContain("kill ended by dave")
  }, 60_000)

  it("calls nothing the model asks for once it is stopped, also while the model is thinking", async () => {
    const { runId } = await ok("dave", "POST", "/api/jobs/stock-chat/run", { message: "What is out?" })
    await until(runId, "waiting_input")
    const calls = received.length
    let release = () => {}
    const thinking = new Promise<void>((resolve) => (reached = resolve))
    held = new Promise((resolve) => (release = resolve))
    try {
      await ok("dave", "POST", `/api/runs/${runId}/messages`, {
        text: "Shelf B",
        question: (await detail(runId)).reply!.question!
      })
      await thinking
      await ok("bob", "POST", `/api/runs/${runId}/kill`)
    } finally {
      held = undefined
      release() // the model answers with a call to stock.listItems
    }
    await until(runId, "cancelled")
    await keepHistory(client, runId, "stopped-while-thinking")
    expect(kinds(await detail(runId))).not.toContain("tool_call")
    expect(received).toHaveLength(calls)
  }, 60_000)

  it("parks a trial of a version the worker does not serve, before asking the model", async () => {
    const run = await startDirect("stale-trial", { trial: { agent: `sha256:${"0".repeat(64)}` } })
    expect(await run.result()).toMatchObject({ status: "parked" })
    const after = await detail("stale-trial")
    expect(after.run).toMatchObject({ trial: true, outcome: "parked" })
    expect(kinds(after)).not.toContain("model")
  }, 60_000)

  it("stops waiting after a while, which is not a failure", async () => {
    const run = await startDirect("walked-away", { inputTimeoutMs: 1_000 })
    expect(await run.result()).toMatchObject({ status: "input_timeout" })
    expect((await detail("walked-away")).run).toMatchObject({ status: "cancelled", outcome: "input_timeout" })
  }, 60_000)
})

describe("the run record", () => {
  it("cannot be changed or removed once written", async () => {
    for (const change of ["UPDATE run_events SET doc = '{}'", "DELETE FROM run_events", "TRUNCATE run_events"]) {
      await expect(pool.query(change)).rejects.toThrow(/append-only/)
    }
  })

  it("stops a run before a call it cannot record", async () => {
    // The database itself refuses the entry, as it would with a full disk.
    await pool.query(`
      CREATE FUNCTION refuse_some() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF NEW.run_id = 'unrecordable' AND NEW.doc LIKE '%"kind":"tool_call"%' THEN RAISE EXCEPTION 'no room'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_some BEFORE INSERT ON run_events FOR EACH ROW EXECUTE FUNCTION refuse_some()`)
    received.length = 0
    const run = await startDirect("unrecordable")
    await until("unrecordable", "waiting_input")
    const { question } = (await detail("unrecordable")).reply!
    await ok("dave", "POST", "/api/runs/unrecordable/messages", { text: "Shelf B", question })

    expect(await run.result()).toMatchObject({ status: "parked" })
    expect(received).toEqual([])
    const after = await detail("unrecordable")
    expect(kinds(after)).not.toContain("tool_call")
    expect(after.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("record parked")
  }, 60_000)

  it("ends a run, and says why, when what the agent said cannot be recorded", async () => {
    await pool.query(`
      CREATE FUNCTION refuse_words() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN
        IF NEW.run_id = 'unsayable' AND NEW.doc LIKE '%"kind":"message"%' THEN RAISE EXCEPTION 'no room'; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER refuse_words BEFORE INSERT ON run_events FOR EACH ROW EXECUTE FUNCTION refuse_words()`)
    const run = await startDirect("unsayable")

    expect(await run.result()).toMatchObject({ status: "parked" })
    const after = await detail("unsayable")
    expect(after.run.status).toBe("failed")
    expect(after.audit.map((a) => `${a.step} ${a.outcome}`)).toContain("record parked")
  }, 60_000)
})

describe("the travel chat demo", () => {
  const answered = new Set<string>()
  /** Answers the agent's next question, once it has asked one that has not been answered. */
  const say = async (runId: string, text: string, who = "dave") => {
    let question: number | undefined
    await expect.poll(async () => {
      question = (await detail(runId, who)).reply?.question
      return question !== undefined && !answered.has(`${runId}:${question}`)
    }, { timeout: 30_000 }).toBe(true)
    answered.add(`${runId}:${question}`)
    await ok(who, "POST", `/api/runs/${runId}/messages`, { text, question })
  }
  const start = async () => {
    const { runId } = await ok("dave", "POST", "/api/jobs/travel-chat/run", {
      message: "What is on in Melbourne in April?"
    })
    await say(runId, "The gala. I fly from Sydney.")
    return runId as string
  }

  beforeAll(async () => {
    const root = new URL("../../../", import.meta.url)
    const json = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"))
    const { documentFile, baseUrl: _, ...integration } = (await json("agents/examples/travel/demo.json")).integration
    // The booking a paid Stripe page starts, as the Stripe variant of the demo declares it.
    const booking = (await json("agents/examples/travel/demo-stripe.json")).integrations[0].operations.find((
      o: { id: string }
    ) => o.id === "confirmBooking")
    await ok("carol", "POST", "/api/integrations", {
      ...integration,
      operations: [...integration.operations, booking],
      baseUrl: travelUrl = await listen(travel.server),
      document: await json(`agents/examples/travel/${documentFile}`)
    })
    await ok("carol", "POST", "/api/definitions/agents", await json("agents/specs/travel-assistant.spec.json"))
    const agent = async () =>
      (await ok("carol", "GET", "/api/definitions")).agents.find((a: any) => a.id === "travel-assistant")
    for (let n = 0; !(await agent()).ready; n++) {
      if (n === 600) throw new Error("the worker did not pick up the agent")
      await new Promise((r) => setTimeout(r, 100))
    }
    const { tenant: __, ...job } = await json("jobs/travel-chat.job.json")
    await ok("carol", "POST", "/api/definitions/jobs", job)
    const found = (await ok("mia", "GET", "/api/jobs")).find((j: any) => j.id === "travel-chat")
    await ok("mia", "POST", "/api/jobs/travel-chat/admit", {
      release: found.release,
      view: ["operator", "approver"],
      edit: [],
      run: ["operator"]
    })
  }, 120_000)

  it("books after someone else approves the invoice, which is made once", async () => {
    const runId = await start()
    await say(runId, "The first one, for Dave Demo.")
    await until(runId, "waiting_approval")
    expect(travel.invoices.size).toBe(0)

    // Separation of duties: whoever asked cannot confirm it.
    const [mine] = (await detail(runId)).approvals
    expect(mine).toMatchObject({ tool: "travel.createInvoice", status: "pending", canDecide: false })
    expect(mine!.summary).toEqual({ flightId: expect.stringMatching(/^FL-/), amount: expect.any(Number) })
    expect((await call("dave", "POST", `/api/approvals/${mine!.id}/decision`, { approved: true })).status).toBe(403)
    expect((await detail(runId, "alice")).approvals[0]!.canDecide).toBe(true)
    await ok("alice", "POST", `/api/approvals/${mine!.id}/decision`, { approved: true })

    await say(runId, "Thanks, that is all.")
    await until(runId, "succeeded")
    const [invoice] = [...travel.invoices.values()]
    expect(travel.invoices.size).toBe(1)
    expect(invoice).toMatchObject({ travellerName: "Dave Demo", amount: mine!.amount })
    const done = await detail(runId)
    expect(done.events.find((e) => e.kind === "tool_call" && e.tool === "travel.createInvoice")).toMatchObject({
      sideEffect: "write",
      approved: true,
      idempotencyKey: `${runId}:4:travel.createInvoice`
    })
    expect(JSON.stringify(done.events)).toContain(invoice!.url)
  }, 120_000)

  it("tried by its builder, reads for real and stops at the invoice without making it", async () => {
    const before = travel.invoices.size
    const body = { input: { message: "What is on in Melbourne in April?" } }
    expect((await call("dave", "POST", "/api/agents/travel-assistant/try", body)).status).toBe(403)
    const { runId } = await ok("carol", "POST", "/api/agents/travel-assistant/try", body)
    await say(runId, "The gala. I fly from Sydney.", "carol")
    await say(runId, "The first one, for Dave Demo.", "carol")
    await until(runId, "succeeded")

    const tried = await detail(runId, "carol")
    expect(tried.run).toMatchObject({ trial: true, outcome: "would_write", requester: "carol" })
    expect(tried.approvals).toEqual([])
    const results = tried.events.flatMap((e) => e.kind === "tool_result" && e.ok ? [e.tool] : [])
    expect(results).toEqual(["travel.listEvents", "travel.searchFlights"])
    expect(tried.events.some((e) => e.kind === "tool_call" && e.tool === "travel.createInvoice")).toBe(false)
    expect(tried.events.at(-1)).toMatchObject({
      kind: "would_write",
      step: 4,
      tool: "travel.createInvoice",
      args: { flightId: expect.stringMatching(/^FL-/), travellerName: "Dave Demo" }
    })
    expect(travel.invoices.size).toBe(before)
  }, 120_000)

  it("never invoices above the hard limit, whoever would approve", async () => {
    const before = travel.invoices.size
    const runId = await start()
    await say(runId, "The business one, for Dave Demo.")
    await until(runId, "failed")
    const denied = await detail(runId)
    expect(denied.run.outcome).toBe("denied")
    expect(denied.approvals).toEqual([])
    expect(denied.events.find((e) => e.kind === "policy" && e.tool === "travel.createInvoice")).toMatchObject({
      decision: "deny"
    })
    expect(travel.invoices.size).toBe(before)
  }, 90_000)

  it(
    "holds a run to the tenant's cap as it is at each call, so a lower one set during the chat refuses the invoice",
    async () => {
      const before = travel.invoices.size
      const runId = await start()
      await ok("carol", "PUT", "/api/settings", { amountCap: 10 })
      try {
        await say(runId, "The first one, for Dave Demo.")
        await until(runId, "failed")
        const denied = await detail(runId)
        expect(denied.run.outcome).toBe("denied")
        expect(denied.approvals).toEqual([])
        expect(denied.events.find((e) => e.kind === "policy" && e.tool === "travel.createInvoice")).toMatchObject({
          decision: "deny"
        })
        expect(travel.invoices.size).toBe(before)
      } finally {
        await ok("carol", "PUT", "/api/settings", { amountCap: 1000 })
      }
    },
    90_000
  )

  it("asks a person instead of refusing above the cap once the tenant turns the cap off", async () => {
    const before = travel.invoices.size
    const runId = await start()
    await ok("carol", "PUT", "/api/settings", { amountCapped: false })
    try {
      await say(runId, "The business one, for Dave Demo.")
      await until(runId, "waiting_approval")
      const [asked] = (await detail(runId)).approvals
      expect(asked).toMatchObject({ tool: "travel.createInvoice", status: "pending" })
      expect(asked!.amount).toBeGreaterThan(1000)
      // Approval is now the only check on the amount: a rejection still makes nothing.
      await ok("alice", "POST", `/api/approvals/${asked!.id}/decision`, { approved: false })
      await until(runId, "failed")
      expect((await detail(runId)).run.outcome).toBe("rejected")
      expect(travel.invoices.size).toBe(before)
    } finally {
      await ok("carol", "PUT", "/api/settings", { amountCapped: true })
    }
  }, 90_000)

  it("books a paid flight when Stripe says so, once a person approves, and once for a repeated event", async () => {
    const root = new URL("../../../", import.meta.url)
    const json = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"))
    await ok("carol", "POST", "/api/definitions/agents", await json("agents/specs/travel-paid.spec.json"))
    await expect.poll(
      async () => (await ok("carol", "GET", "/api/definitions")).agents.find((a: any) => a.id === "travel-paid")?.ready,
      { timeout: 60_000 }
    ).toBe(true)
    // The job as shipped in git, made in the console: started by a Stripe webhook, never by hand.
    const { tenant: _, push: { maxStringLength: __, ...push }, ...job } = await json("jobs/travel-paid.job.json")
    await ok("carol", "POST", "/api/definitions/jobs", { ...job, push })
    const found = (await ok("mia", "GET", "/api/jobs")).find((j: any) => j.id === "travel-paid")
    expect(found.push).toMatchObject({ format: "stripe", eventType: "checkout.session.completed" })
    await ok("mia", "POST", "/api/jobs/travel-paid/admit", {
      release: found.release,
      view: ["operator", "approver"],
      edit: [],
      run: []
    })

    // Stripe's side: the session the payment page made, paid, signed with the endpoint's secret.
    const whsec = "whsec_test_travel"
    const hooks = createHookApp({
      jobs: [],
      store,
      controller,
      scopes,
      secrets: staticSecrets({ "hook-acme-stripe": [whsec] })
    })
    const { flights } = await (await fetch(`${travelUrl}/flights?from=Sydney&to=Melbourne&date=2027-04-08`)).json()
    const event = JSON.stringify({
      id: "evt_paid_1",
      object: "event",
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_1", client_reference_id: flights[0].id, amount_total: 21_200 } }
    })
    const send = (body = event, secret = whsec) => {
      const t = String(Math.floor(Date.now() / 1000))
      const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")
      return hooks.request("/hooks/travel-paid", {
        method: "POST",
        body,
        headers: { "content-type": "application/json", "stripe-signature": `t=${t},v1=${v1}` }
      })
    }
    expect((await send(event, "whsec_someone_else")).status).toBe(401)
    const sent = await send()
    expect(sent.status).toBe(202)
    const { runId } = await sent.json() as { runId: string }

    // A webhook run gets no waiver: the booking waits for a person.
    await until(runId, "waiting_approval")
    expect(travel.bookings.size).toBe(0)
    const [booking] = (await detail(runId, "alice")).approvals
    expect(booking).toMatchObject({ tool: "travel.confirmBooking", status: "pending", canDecide: true })
    await ok("alice", "POST", `/api/approvals/${booking!.id}/decision`, { approved: true })
    await until(runId, "succeeded")
    expect([...travel.bookings.values()]).toEqual([
      expect.objectContaining({ flightId: flights[0].id, paymentId: "cs_test_1" })
    ])

    // Stripe sends an event again when it is not sure it arrived: the same run, nothing booked twice.
    expect(await (await send()).json()).toEqual({ runId, duplicate: true })
    expect(travel.bookings.size).toBe(1)
  }, 120_000)
})

describe("a chat kept as a test", () => {
  const agentReady = async () => {
    for (let n = 0;; n++) {
      const found = (await ok("carol", "GET", "/api/definitions")).agents.find((a: any) => a.id === spec.id)
      if (found?.ready) return
      if (n === 600) throw new Error("the worker did not pick up the agent")
      await new Promise((r) => setTimeout(r, 100))
    }
  }
  const change = async (over: Record<string, unknown>) => {
    await ok("carol", "PUT", `/api/definitions/agents/${spec.id}`, { ...spec, ...over })
    await agentReady()
  }
  const runTests = async () => {
    const { runIds } = await ok("carol", "POST", `/api/agents/${spec.id}/tests/run`, {})
    expect(runIds).toHaveLength(1)
    await expect.poll(async () => (await call("carol", "GET", `/api/runs/${runIds[0]}`)).body.run?.status, {
      timeout: 30_000
    }).toMatch(/succeeded|failed/)
    const { tests } = await ok("carol", "GET", `/api/agents/${spec.id}/tests`)
    return { runId: runIds[0] as string, latest: tests[0].results.latest[0] }
  }

  it("replays after the instructions change, calling nothing, and fails on a call it did not record", async () => {
    const { runId } = await ok("dave", "POST", "/api/jobs/stock-chat/run", { message: "What is out?" })
    await until(runId, "waiting_input")
    await ok("dave", "POST", `/api/runs/${runId}/messages`, {
      text: "Shelf B",
      question: (await detail(runId)).reply!.question
    })
    await until(runId, "succeeded")
    await ok("carol", "POST", `/api/runs/${runId}/tests`, {
      id: "what-is-out",
      name: "What is out on shelf B",
      expect: { answer: { match: "contains", value: "I-1" } }
    })

    // Only the words change: the test still passes, and the shelf is never asked.
    await change({ instructions: "Help the person find what is out of stock. Be brief." })
    const before = received.length
    const passed = await runTests()
    expect(passed.latest).toMatchObject({ result: "pass" })
    const replayed = await detail(passed.runId, "carol")
    expect(replayed.run).toMatchObject({ trial: true, outcome: "succeeded" })
    expect(replayed.events.find((e) => e.kind === "tool_call")).toMatchObject({
      tool: "stock.listItems",
      replayed: true
    })
    expect(replayed.events.find((e) => e.kind === "message" && e.from === "user")).toMatchObject({
      text: "Shelf B",
      by: "recording"
    })
    expect(received.length).toBe(before)

    // Now it looks at something no recorded run looked at: the test fails, and says what.
    await ok("carol", "POST", "/api/integrations", {
      id: "shelves",
      baseUrl: `http://127.0.0.1:${(upstream.address() as { port: number }).port}`,
      document: {
        openapi: "3.0.0",
        info: { title: "Shelves" },
        paths: { "/shelves": { get: { operationId: "listShelves" } } }
      },
      operations: [{ id: "listShelves", description: "The shelves", classification: "internal" }]
    })
    await change({
      instructions: "Help the person find what is out of stock. Check the shelves first.",
      tools: ["stock.listItems", "shelves.listShelves"]
    })
    const failed = await runTests()
    expect(failed.latest).toMatchObject({
      result: "fail",
      problems: ["it called shelves.listShelves with {}, which the recording does not have"]
    })
    expect((await detail(failed.runId, "carol")).run.outcome).toBe("unrecorded")
    expect(received.length).toBe(before)
  }, 120_000)
})
