// The revenue pack end to end: installed as `pnpm demo revenue` does, its jobs admitted, on the control API on a real
// Postgres, the generic worker on a real Temporal server and the made-up back office over HTTP. A collections desk (a lead
// and its team) chases overdue invoices; a qualifier scores leads; a digest adds up what is overdue. Only the model is
// scripted, as a model that follows its instructions and skills would act. Needs Docker.
import { tenantQueue } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPackCatalog,
  packsRoot,
  poolQueryable,
  PostgresStore,
  type RunDetail,
  type Scopes,
  tenantId
} from "@agent-platform/control-api"
import { backOfficeApi } from "@agent-platform/revenue-example"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { Call as ApiCall } from "../src/client"
import { setUpPack } from "../src/demo-pack"
import { program } from "../src/program"

const TASK_QUEUE = "revenue-test"
// Each tenant's runs in a namespace of its own, as a deployment has them: team members, schedules and signals too.
const NAMESPACE = "revenue-{tenant}"

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const office = backOfficeApi()

// ---- The model, as one that follows its instructions and its skills would act ----
// A tool result is numbered by the step that follows its call: the first call's answer is step 1.

type Call = [string, Record<string, unknown>]
const note = { note_to_self: "as instructed" }
const taskInput = (user: string) => JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
const resultAt = (user: string, step: number) => {
  const found = new RegExp(`kind="tool_result" step="${step}">(.*?)</untrusted_data>`).exec(user)
  const result = JSON.parse(found![1]!)
  return typeof result.text === "string" ? JSON.parse(result.text) : result
}
const stepsSoFar = (user: string) => user.match(/^\d+\. /gm)?.length ?? 0
const memberTask = (user: string) => JSON.parse(taskInput(user).task)

interface Handed {
  agent: string
  task: string
  status: string
  output?: Record<string, string>
}
const handedBack = (user: string, step: number): Handed[] => resultAt(user, step).results
const hand = (tasks: Array<{ agent: string; task: unknown }>): Call => [
  "delegate",
  { ...note, tasks: tasks.map((t) => ({ agent: t.agent, task: JSON.stringify(t.task) })) }
]

/**
 * The collections desk: ask the analyst, have each reminder written, then sent. The input says if the analyst is to slip.
 * The lead sees only the start of each task it handed (the workflow cuts it), so it keeps the invoices it was told of.
 */
const desk = (user: string): Call => {
  const slip = taskInput(user).slip === true
  const toRemind = (): Array<{ invoiceId: string; amount: number }> =>
    (JSON.parse(handedBack(user, 1)[0]!.output!.answer!) as Array<
      { invoiceId: string; amount: number; remind: boolean }
    >)
      .filter((i) => i.remind)
  switch (stepsSoFar(user)) {
    case 0:
      return hand([{ agent: "payment-analyst", task: { slip } }])
    case 1: {
      const invoices: Array<Record<string, unknown>> = JSON.parse(handedBack(user, 1)[0]!.output!.answer!)
      return hand(
        invoices.filter((i) => i["remind"]).map((i) => ({
          agent: "reminder-writer",
          task: {
            invoiceId: i["invoiceId"],
            customerName: i["customerName"],
            amount: i["amount"],
            dueOn: i["dueOn"],
            daysOverdue: i["daysOverdue"]
          }
        }))
      )
    }
    case 2: {
      const invoices = toRemind()
      return hand(
        handedBack(user, 2).map((w, i) => ({
          agent: "reminder-sender",
          task: { invoiceId: invoices[i]!.invoiceId, amount: invoices[i]!.amount, message: w.output!.message }
        }))
      )
    }
    default: {
      const invoices = toRemind()
      return ["finish_run", {
        answer: handedBack(user, 3).map((s, i) => `${invoices[i]!.invoiceId}: ${s.status}`).join(", ")
      }]
    }
  }
}

const analyst = (user: string): Call => {
  if (stepsSoFar(user) === 0) return ["backoffice__listOverdue", note]
  const slip = memberTask(user).slip === true
  const invoices = resultAt(user, 1).invoices.map((i: Record<string, unknown>) => ({
    ...i,
    // The rule is three reminders and EUR 1,000; a slip forgets the second.
    remind: (i["reminders"] as number) < 3 && (slip || (i["amount"] as number) <= 1000)
  }))
  return ["finish_run", { answer: JSON.stringify(invoices) }]
}

const writer = (user: string, system: string): Call => {
  const invoice = memberTask(user)
  if (stepsSoFar(user) === 0) return ["read_skill", { ...note, id: "dunning-rules" }]
  // Only once the skill has been read is its rule in the prompt: the signature is that rule.
  const signed = system.includes("Accounts team") ? "\n\nAccounts team" : ""
  return ["finish_run", {
    message:
      `Hello ${invoice.customerName}, invoice ${invoice.invoiceId} for EUR ${invoice.amount} was due on ${invoice.dueOn}.${signed}`
  }]
}

const sender = (user: string): Call => {
  const { invoiceId, amount, message } = memberTask(user)
  if (stepsSoFar(user) === 0) return ["backoffice__sendReminder", { ...note, invoiceId, amount, message }]
  return ["finish_run", { answer: resultAt(user, 1).reminderId }]
}

/** What the skill says, as points: a model that follows it. */
const score = (lead: Record<string, any>) => {
  const said = String(lead["message"]).toLowerCase()
  const size = lead["employees"] >= 250 ? 30 : lead["employees"] >= 50 ? 20 : lead["employees"] >= 10 ? 10 : 0
  const wrote = (/budget|decide/.test(said) ? 25 : 0) + (/\d+ (depots|sites|users|teams)/.test(said) ? 15 : 0) +
    (/just looking|free plan/.test(said) ? -10 : 0)
  const source =
    ({ "customer referral": 20, "demo request": 15, event: 10 } as Record<string, number>)[lead["source"]] ?? 0
  const sum = size + wrote + source
  if (lead["existingCustomer"]) {
    return { score: Math.max(70, sum), tier: "hot", nextStep: "Account manager follows up on the expansion." }
  }
  const clamped = Math.min(100, Math.max(0, sum))
  return clamped >= 70
    ? { score: clamped, tier: "hot", nextStep: "Sales calls within one working day." }
    : clamped >= 40
    ? { score: clamped, tier: "warm", nextStep: "Send the product overview and book a call." }
    : { score: clamped, tier: "cold", nextStep: "Add to the newsletter, no call." }
}

const qualifier = (user: string, system: string): Call => {
  const { leadId } = taskInput(user)
  switch (stepsSoFar(user)) {
    case 0:
      return ["backoffice__getLead", { ...note, leadId }]
    case 1:
      return ["read_skill", { ...note, id: "lead-scoring" }]
    case 2:
      return system.includes("Tier: 70 or more is hot")
        ? ["backoffice__qualifyLead", { ...note, leadId, ...score(resultAt(user, 1)) }]
        : ["finish_run", { tier: "cold", score: 0, why: "the rules were not in the prompt" }]
    default: {
      const recorded = resultAt(user, 3)
      return ["finish_run", { tier: recorded.tier, score: recorded.score, why: "by the lead-scoring rules" }]
    }
  }
}

const digest = (user: string): Call => {
  switch (stepsSoFar(user)) {
    case 0:
      return ["backoffice__listOverdue", note]
    case 1:
      return ["backoffice__listLeads", note]
    default: {
      const invoices: Array<{ amount: number }> = resultAt(user, 1).invoices
      return ["finish_run", {
        overdueTotal: invoices.reduce((sum, i) => sum + i.amount, 0),
        summary: `${invoices.length} invoices overdue; ${resultAt(user, 2).leads.length} leads.`
      }]
    }
  }
}

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const [name, args] = system.includes("You run the collections desk")
      ? desk(user)
      : system.includes("You work out which overdue invoices")
      ? analyst(user)
      : system.includes("Write one payment reminder")
      ? writer(user, system)
      : system.includes("Send the reminder in the task")
      ? sender(user)
      : system.includes("Qualify the lead")
      ? qualifier(user, system)
      : digest(user)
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
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], hookSecrets: ["crm-hook"] } }
}

let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let client: Client
let connection: Connection
let worker: Fiber.Fiber<unknown, unknown>
let specs = ""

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
const detail = (runId: string): Promise<RunDetail> => ok("dave", "GET", `/api/runs/${runId}`)

const start = (agentId: string, workflowId: string, input: Record<string, unknown> = {}) =>
  client.workflow.start("agentRun", {
    taskQueue: tenantQueue(TASK_QUEUE, "acme"),
    workflowId,
    args: [{ agentId, tenant: "acme", requester: "dave", input }]
  })

/** Runs an admitted job of the pack, as the operator would. */
const runJob = async (job: string): Promise<string> => (await ok("dave", "POST", `/api/jobs/${job}/run`, {})).runId

/** Decides the next approval a run asks for, as someone who did not ask for the run. */
const decide = async (runId: string, approved: boolean) => {
  let pending: RunDetail["approvals"][number] | undefined
  await expect.poll(async () => {
    pending = (await call("dave", "GET", `/api/runs/${runId}`)).body.approvals?.find((a: any) => a.status === "pending")
    return pending !== undefined
  }, { timeout: 60_000 }).toBe(true)
  await ok("alice", "POST", `/api/approvals/${pending!.id}/decision`, { approved })
  return pending
}

const remindersOf = (invoiceId: string) => [...office.reminders.values()].filter((r) => r.invoiceId === invoiceId)

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal({ namespaces: ["revenue-acme"] })])
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())

  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE, undefined, NAMESPACE, [
      tenantId("acme")
    ]),
    ingestTokens: { acme: "ingest" }, // the tenant's own, as in production: each run's first report is checked
    scopes,
    packs: await Effect.runPromise(loadPackCatalog(packsRoot))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })

  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection, namespace: "revenue-acme" })
  specs = await mkdtemp(join(tmpdir(), "no-specs-")) // nothing in git: every agent comes from the pack
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    TEMPORAL_NAMESPACE: NAMESPACE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: specs,
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: await listen(model)
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )

  // The tenant admin installs the pack as the demo does, on the scripted model.
  const admin: ApiCall = (path, body, method = body === undefined ? "GET" : "POST") => ok("carol", method, path, body)
  const wanted = {
    id: "revenue",
    settings: { address: await listen(office.server), model: { provider: "ollama", id: "stand-in" } }
  }
  const { jobs, said } = await setUpPack(admin, wanted)
  expect(said).toBe("version 1.0.0 installed")
  expect(await setUpPack(admin, wanted)).toEqual({ jobs, said: "there" })

  // A manager admits each job, once a worker serves its agent.
  for (const id of jobs) {
    await vi.waitFor(async () => {
      const { release } = (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === id)
      const grants = { view: ["operator", "approver"], edit: [], run: ["operator"] }
      await ok("mia", "POST", `/api/jobs/${id}/admit`, { release, ...grants })
    }, { timeout: 90_000, interval: 500 })
  }
}, 600_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  api?.close()
  model.close()
  office.server.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  if (specs) await rm(specs, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

describe("the collections desk", () => {
  it("reminds what the rules allow, each reminder written to the skill and approved by someone else", async () => {
    const id = await runJob("acme-collections")
    const run = client.workflow.getHandle(id)
    // Round 2 is the senders: one per invoice that may be reminded (INV-2063 is above EUR 1,000, INV-2070 had three).
    expect(office.reminders.size).toBe(0)
    expect(await decide(`${id}.2.1`, true)).toMatchObject({ tool: "backoffice.sendReminder" })
    expect(await decide(`${id}.2.2`, true)).toMatchObject({ tool: "backoffice.sendReminder" })
    expect(await run.result()).toMatchObject({ status: "succeeded" })
    expect((await run.result() as any).output.answer).toBe("INV-2041: succeeded, INV-2057: succeeded")

    expect(remindersOf("INV-2041")).toEqual([expect.objectContaining({ amount: 90 })])
    expect(remindersOf("INV-2057")).toEqual([expect.objectContaining({ amount: 600 })])
    expect(remindersOf("INV-2063")).toEqual([])
    expect(remindersOf("INV-2070")).toEqual([])
    // The writer read its skill before it wrote: the rule's own sign-off is in what was sent.
    expect(remindersOf("INV-2041")[0]!.message).toContain("Accounts team")

    // The lead's record leads to every member's run, in rounds.
    const members = (await detail(id)).events.flatMap((e) => e.kind === "delegation" ? e.tasks : [])
    expect(members.map((m) => `${m.agent} ${m.runId}`)).toEqual([
      `payment-analyst ${id}.0.1`,
      `reminder-writer ${id}.1.1`,
      `reminder-writer ${id}.1.2`,
      `reminder-sender ${id}.2.1`,
      `reminder-sender ${id}.2.2`
    ])
    expect((await detail(`${id}.1.1`)).events.some((e) => e.kind === "tool_call" && e.tool === "read_skill")).toBe(true)
    expect((await detail(`${id}.2.1`)).run).toMatchObject({
      agentId: "reminder-sender",
      requester: "dave",
      parent: id
    })
  }, 180_000)

  it("sends nothing for an invoice whose reminder a person rejects", async () => {
    office.reminders.clear()
    for (const invoice of office.invoices.values()) if (invoice.invoiceId !== "INV-2070") invoice.reminders = 0
    const run = await start("collections-desk", "turned-down")
    await decide("turned-down.2.1", false)
    await decide("turned-down.2.2", true)
    expect(await run.result()).toMatchObject({ status: "succeeded" })
    expect((await run.result() as any).output.answer).toMatch(/INV-2041: (failed|denied|rejected)/)
    expect(remindersOf("INV-2041")).toEqual([])
    expect(remindersOf("INV-2057")).toHaveLength(1)
  }, 180_000)

  it("stops a reminder above the cap even when the analyst slips and the sender is asked to send it", async () => {
    office.reminders.clear()
    for (const invoice of office.invoices.values()) if (invoice.invoiceId !== "INV-2070") invoice.reminders = 0
    const run = await start("collections-desk", "cap", { slip: true })
    // INV-2041, INV-2057 and INV-2063 go to the senders; the one above EUR 1,000 never reaches a person.
    await decide("cap.2.1", true)
    await decide("cap.2.2", true)
    await run.result()
    expect(remindersOf("INV-2063")).toEqual([])
    expect((await detail("cap.2.3")).run.outcome).toBe("denied")
    expect(remindersOf("INV-2041")).toHaveLength(1)
    expect(remindersOf("INV-2057")).toHaveLength(1)
  }, 180_000)
})

describe("lead qualification", () => {
  const qualify = async (leadId: string) => {
    const id = `lead-${leadId}`
    const run = await start("lead-qualifier", id, { leadId })
    expect(await decide(id, true)).toMatchObject({ tool: "backoffice.qualifyLead" })
    return (await run.result() as any).output
  }

  it("scores each lead by the rules it read, and writes the result once a person approves", async () => {
    expect(await qualify("L-501")).toMatchObject({ tier: "hot", score: 85 })
    expect(await qualify("L-502")).toMatchObject({ tier: "cold", score: 0 })
    expect(await qualify("L-503")).toMatchObject({ tier: "hot", score: 70 })
    expect(office.leads.get("L-501")?.qualification).toMatchObject({
      tier: "hot",
      nextStep: "Sales calls within one working day."
    })
    expect(office.leads.get("L-503")?.qualification?.nextStep).toBe("Account manager follows up on the expansion.")
  }, 180_000)
})

describe("the weekly digest", () => {
  it("adds up what is overdue and writes nothing", async () => {
    const before = office.reminders.size
    const id = await runJob("acme-revenue-digest")
    const result = await client.workflow.getHandle(id).result() as any
    expect(result).toMatchObject({ status: "succeeded" })
    expect(result.output.overdueTotal).toBe(90 + 600 + 2400 + 180)
    expect(office.reminders.size).toBe(before)
    expect((await detail(id)).approvals).toEqual([])
  }, 120_000)
})
