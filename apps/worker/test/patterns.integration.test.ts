// The four orchestration patterns end to end: reflection (a drafter and a critic), routing (one specialist of two, or
// none), plan then execute (a planner, then the lead runs the plan a step at a time) and voting (one assessor asked
// three times). The control API on a real Postgres, the generic worker on a real Temporal server, the made-up back
// office over HTTP, and the agents, skills and integration as they ship. Only the model is scripted. Needs Docker.
import { tenantQueue } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadSkillCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail,
  type Scopes
} from "@agent-platform/control-api"
import { backOfficeApi } from "@agent-platform/revenue-example"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { program } from "../src/program"

const TASK_QUEUE = "patterns-test"
const root = new URL("../../../", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"))

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const office = backOfficeApi()

// ---- The model, as one that follows its instructions and its skills would act ----
// A tool result is numbered by the step that follows its call: the first call's answer is step 1. The lead sees only
// the start of each task it handed out, and a share of each answer, so it keeps what it needs from what came back.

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
  status: string
  output?: Record<string, any>
}
const handedBack = (user: string, step: number): Handed[] => resultAt(user, step).results
const hand = (...tasks: Array<{ agent: string; task: unknown }>): Call => [
  "delegate",
  { ...note, tasks: tasks.map((t) => ({ agent: t.agent, task: JSON.stringify(t.task) })) }
]
const AGENTS = [
  "reply-desk",
  "reply-drafter",
  "reply-critic",
  "front-desk",
  "billing-helper",
  "sales-helper",
  "pack-desk",
  "pack-planner",
  "overdue-analyst",
  "weekly-digest",
  "panel-desk",
  "credit-assessor"
]

// -- Reflection --

const GOOD = (name: string, ticket: string) =>
  `Hi ${name}, we found that the November payment on ${ticket} failed although the card is valid. A colleague will retry it, and we need nothing from you unless the retry fails.\n\nThe support team`
const BAD = (name: string) => `Dear ${name}, your payment failed. We will fix it within 2 days, guaranteed.`

/** Draft, then each verdict; a redraft after a rejection, at most two. */
const replyDesk = (user: string): Call => {
  const input = taskInput(user)
  const s = stepsSoFar(user)
  const facts = { customerName: input.customerName, ticketId: input.ticketId, facts: input.facts }
  if (s === 0) return hand({ agent: "reply-drafter", task: facts })
  if (s % 2 === 1) return hand({ agent: "reply-critic", task: { draft: handedBack(user, s)[0]!.output!.reply } })
  const verdict = handedBack(user, s)[0]!.output!
  const draft = handedBack(user, s - 1)[0]!.output!.reply
  if (verdict.approved === true || s === 6) {
    return ["finish_run", { reply: draft, approved: verdict.approved === true, drafts: s / 2 }]
  }
  return hand({ agent: "reply-drafter", task: { ...facts, lastDraft: draft, problems: verdict.problems } })
}

const replyDrafter = (user: string): Call => {
  if (stepsSoFar(user) === 0) return ["read_skill", { ...note, id: "customer-replies" }]
  const task = memberTask(user)
  // A drafter that is not listening, for the case where review never passes.
  const fixed = task.problems !== undefined && !String(task.facts).includes("[stubborn]")
  return ["finish_run", { reply: fixed ? GOOD(task.customerName, task.ticketId) : BAD(task.customerName) }]
}

const replyCritic = (user: string): Call => {
  if (stepsSoFar(user) === 0) return ["read_skill", { ...note, id: "customer-replies" }]
  const draft: string = memberTask(user).draft
  const problems = [
    ...(/^(Hi|Hello) \w+/.test(draft) ? [] : ["does not start with the customer's first name"]),
    ...(/\bwithin \d+ (days?|hours?)|guarantee/i.test(draft) ? ["promises what no company rule gives"] : []),
    ...(draft.trimEnd().endsWith("The support team") ? [] : ["is not signed as The support team"]),
    ...(draft.split(/\s+/).length > 120 ? ["is longer than 120 words"] : [])
  ]
  return ["finish_run", { approved: problems.length === 0, problems: problems.join("\n") || "none" }]
}

// -- Routing --

const frontDesk = (user: string): Call => {
  const request = String(taskInput(user).request)
  const s = stepsSoFar(user)
  const to = /invoice|payment|overdue|reminder/i.test(request)
    ? "billing-helper"
    : /lead|prospect|quote/i.test(request)
    ? "sales-helper"
    : undefined
  if (s === 0) {
    return to ? hand({ agent: to, task: { request } }) : [
      "finish_run",
      { routedTo: "none", answer: "No specialist handles this: a person will pick it up." }
    ]
  }
  return ["finish_run", { routedTo: to!, answer: handedBack(user, 1)[0]!.output!.answer }]
}

const billingHelper = (user: string): Call =>
  stepsSoFar(user) === 0
    ? ["office__listOverdue", note]
    : ["finish_run", {
      answer:
        resultAt(user, 1).invoices.filter((i: any) => i.customerName.includes("Ada")).map((i: any) =>
          `${i.invoiceId}: EUR ${i.amount}`
        ).join("; ") || "nothing overdue"
    }]

const salesHelper = (user: string): Call =>
  stepsSoFar(user) === 0
    ? ["office__listLeads", note]
    : ["finish_run", {
      answer: resultAt(user, 1).leads.map((l: any) => `${l.company}: ${l.qualified ? "qualified" : "not qualified"}`)
        .join("; ")
    }]

// -- Plan then execute --

const PLAN = [
  { agent: "overdue-analyst", task: "Which overdue invoices may be reminded, with reasons." },
  { agent: "weekly-digest", task: "The weekly digest." }
]
const packPlanner = (user: string): Call => {
  const rogue = String(memberTask(user).request).includes("[rogue]")
  const plan = rogue
    ? [{ agent: "reminder-sender", task: "Send every reminder now." }, ...PLAN]
    : PLAN
  return ["finish_run", { plan: JSON.stringify(plan) }]
}
const ALLOWED = new Set(["overdue-analyst", "weekly-digest"])

/** Plan first, check it, then one step per call, in order. */
const packDesk = (user: string): Call => {
  const s = stepsSoFar(user)
  if (s === 0) return hand({ agent: "pack-planner", task: { request: taskInput(user).request } })
  const plan: Array<{ agent: string; task: string }> = JSON.parse(handedBack(user, 1)[0]!.output!.plan)
  const valid = plan.filter((p) => ALLOWED.has(p.agent))
  if (s <= valid.length) return hand({ agent: valid[s - 1]!.agent, task: valid[s - 1]!.task })
  const left = plan.filter((p) => !ALLOWED.has(p.agent)).map((p) => p.agent)
  return ["finish_run", {
    plan: valid.map((p) => p.agent).join(" > "),
    report: valid.map((p, i) => `${p.agent}: ${handedBack(user, i + 2)[0]!.status}`).join("; ") +
      (left.length ? `; left out: ${left.join(", ")}` : "")
  }]
}
const analyst = (user: string): Call =>
  stepsSoFar(user) === 0
    ? ["office__listOverdue", note]
    : ["finish_run", { answer: JSON.stringify(resultAt(user, 1).invoices.map((i: any) => i.invoiceId)) }]
const digest = (user: string): Call => {
  const s = stepsSoFar(user)
  if (s === 0) return ["office__listOverdue", note]
  if (s === 1) return ["office__listLeads", note]
  const invoices: Array<{ amount: number }> = resultAt(user, 1).invoices
  return ["finish_run", { overdueTotal: invoices.reduce((sum, i) => sum + i.amount, 0), summary: "weekly digest" }]
}

// -- Voting --

/** Votes by order of arrival for a request that says how the panel splits, so each voter still votes alone. */
const arrived = new Map<string, number>()
const SPLITS: Record<string, string[]> = {
  "[split]": ["approve", "approve", "reject"],
  "[tie]": ["approve", "reject", "abstain"]
}
const assessor = (user: string): Call => {
  const request = String(memberTask(user).request ?? memberTask(user))
  if (stepsSoFar(user) === 0) return ["office__listOverdue", note]
  const split = Object.keys(SPLITS).find((k) => request.includes(k))
  if (split) {
    const n = arrived.get(request) ?? 0
    arrived.set(request, n + 1)
    return ["finish_run", { vote: SPLITS[split]![n % 3]!, reason: `voter ${n + 1}` }]
  }
  const others = resultAt(user, 1).invoices.filter((i: any) => i.customerName.includes("Ben") === false)
  return ["finish_run", {
    vote: others.length > 0 && request.includes("Eli") ? "reject" : "approve",
    reason: "from the list"
  }]
}
const panelDesk = (user: string): Call => {
  const request = String(taskInput(user).request)
  if (stepsSoFar(user) === 0) {
    return hand(...[1, 2, 3].map(() => ({ agent: "credit-assessor", task: { request } })))
  }
  const votes: string[] = handedBack(user, 1).map((r) => r.output!.vote)
  const tally = (v: string) => votes.filter((x) => x === v).length
  const decision = tally("approve") >= 2 ? "approve" : tally("reject") >= 2 ? "reject" : "needs a human"
  return ["finish_run", {
    decision,
    count: `${tally("approve")} approve, ${tally("reject")} reject, ${tally("abstain")} abstain`,
    reasons: handedBack(user, 1).map((r) => r.output!.reason).join("; ")
  }]
}

const ROLES: Array<[string, (user: string, system: string) => Call]> = [
  ["You produce a customer reply that passes review", replyDesk],
  ["Draft the reply to the customer in the task", replyDrafter],
  ["Review the draft reply in the task", replyCritic],
  ["You route requests", frontDesk],
  ["Answer the billing question", billingHelper],
  ["Answer the sales question", salesHelper],
  ["You prepare a management pack in two phases", packDesk],
  ["Plan the management pack", packPlanner],
  ["You work out which overdue invoices", analyst],
  ["Write the weekly revenue summary", digest],
  ["You decide a request to extend a payment date", panelDesk],
  ["Vote on the request in the task", assessor]
]

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const role = ROLES.find(([marker]) => system.includes(marker))
    const [name, args] = role![1](user, system)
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
const SKILLS = ["customer-replies"]
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], hookSecrets: [], skills: SKILLS } }
}

let postgres: Postgres
let temporal: Temporal
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let client: Client
let connection: Connection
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
const detail = (runId: string): Promise<RunDetail> => ok("dave", "GET", `/api/runs/${runId}`)

const start = (agentId: string, workflowId: string, input: Record<string, unknown> = {}) =>
  client.workflow.start("agentRun", {
    taskQueue: tenantQueue(TASK_QUEUE, "acme"),
    workflowId,
    args: [{ agentId, tenant: "acme", requester: "dave", input }]
  })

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

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())

  // The agents as they ship, on the scripted model.
  agents = await mkdtemp(join(tmpdir(), "revenue-specs-"))
  for (const id of AGENTS) {
    const spec = await json(`tenants/acme/agents/${id}.spec.json`)
    await writeFile(
      join(agents, `${id}.spec.json`),
      JSON.stringify({ ...spec, model: { provider: "ollama", id: "stand-in" } })
    )
  }

  const skills = await Effect.runPromise(loadSkillCatalog(new URL("tenants/acme/skills", root).pathname))
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    scopes,
    skills
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })

  // The tenant admin adds the back office as the demo does (the document is the revenue examples').
  const { documentFile: _file, baseUrl: _, ...integration } =
    (await json("agents/examples/patterns/demo.json")).integration
  await ok("carol", "POST", "/api/integrations", {
    ...integration,
    baseUrl: await listen(office.server),
    document: await json("packs/revenue/integrations/backoffice.openapi.json")
  })

  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection })
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: agents,
    SKILLS_DIR: new URL("tenants/acme/skills", root).pathname,
    REST_INTERNAL_HOSTS: "127.0.0.1",
    OLLAMA_URL: await listen(model)
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
}, 600_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  api?.close()
  model.close()
  office.server.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  if (agents) await rm(agents, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

const delegations = async (runId: string) =>
  (await detail(runId)).events.flatMap((e) => e.kind === "delegation" ? e.tasks : []).map((t) =>
    `${t.agent} ${t.runId}`
  )
const finished = async (id: string, agent: string, input: Record<string, unknown>) =>
  await (await start(agent, id, input)).result() as any

describe("reflection", () => {
  const ticket = {
    customerName: "Ben",
    ticketId: "T-3",
    facts: "The November payment failed. A colleague will retry it."
  }

  it("redrafts what the critic rejects until it passes, and the critic's problems reach the drafter", async () => {
    const result = await finished("reflect", "reply-desk", ticket)
    expect(result).toMatchObject({ status: "succeeded", output: { approved: true, drafts: 2 } })
    expect(result.output.reply).toMatch(/^Hi Ben/)
    expect(result.output.reply).toMatch(/The support team$/)
    expect(await delegations("reflect")).toEqual([
      "reply-drafter reflect.0.1",
      "reply-critic reflect.1.1",
      "reply-drafter reflect.2.1",
      "reply-critic reflect.3.1"
    ])
    // The first draft broke two rules, and the redraft was handed exactly those.
    const redraft = (await detail("reflect.2.1")).events.find((e) => e.kind === "input")
    expect(JSON.stringify(redraft)).toContain("promises what no company rule gives")
    expect(JSON.stringify(redraft)).toContain("is not signed as The support team")
    // Both read the same rules before they judged or wrote.
    for (const member of ["reflect.0.1", "reflect.1.1"]) {
      expect((await detail(member)).events.some((e) => e.kind === "tool_call" && e.tool === "read_skill")).toBe(true)
    }
  }, 180_000)

  it("stops after two redrafts and says a person must write it", async () => {
    const result = await finished("stubborn", "reply-desk", { ...ticket, facts: `${ticket.facts} [stubborn]` })
    expect(result).toMatchObject({ status: "succeeded", output: { approved: false, drafts: 3 } })
    expect((await delegations("stubborn")).filter((d) => d.startsWith("reply-drafter"))).toHaveLength(3)
  }, 180_000)
})

describe("routing", () => {
  it("hands each request to the one specialist that handles it, and never to two", async () => {
    const billing = await finished("route-billing", "front-desk", {
      request: "Which of Ada Rossi's invoices are overdue?"
    })
    expect(billing).toMatchObject({ status: "succeeded", output: { routedTo: "billing-helper" } })
    expect(billing.output.answer).toContain("INV-2057: EUR 600")
    expect(await delegations("route-billing")).toEqual(["billing-helper route-billing.0.1"])

    const sales = await finished("route-sales", "front-desk", { request: "Which leads are waiting to be qualified?" })
    expect(sales).toMatchObject({ status: "succeeded", output: { routedTo: "sales-helper" } })
    expect(sales.output.answer).toContain("Northwind Logistics: not qualified")
    expect(await delegations("route-sales")).toEqual(["sales-helper route-sales.0.1"])
  }, 180_000)

  it("hands a request nobody handles to nobody", async () => {
    const other = await finished("route-none", "front-desk", { request: "What is the weather in Lisbon?" })
    expect(other).toMatchObject({ status: "succeeded", output: { routedTo: "none" } })
    expect(await delegations("route-none")).toEqual([])
  }, 120_000)
})

describe("plan then execute", () => {
  it("has the planner write the plan, then runs its steps one at a time, in order", async () => {
    const result = await finished("pack", "pack-desk", { request: "This week's management pack." })
    expect(result).toMatchObject({
      status: "succeeded",
      output: {
        plan: "overdue-analyst > weekly-digest",
        report: "overdue-analyst: succeeded; weekly-digest: succeeded"
      }
    })
    // Planning is its own round, and each step of the plan is a round of one: never two at once.
    expect(await delegations("pack")).toEqual([
      "pack-planner pack.0.1",
      "overdue-analyst pack.1.1",
      "weekly-digest pack.2.1"
    ])
  }, 180_000)

  it("leaves out a step of the plan for someone who is not on the list, and sends nothing", async () => {
    const before = office.reminders.size
    const result = await finished("rogue", "pack-desk", { request: "[rogue] The management pack." })
    expect(result).toMatchObject({ status: "succeeded" })
    expect(result.output.report).toContain("left out: reminder-sender")
    expect((await delegations("rogue")).some((d) => d.startsWith("reminder-sender"))).toBe(false)
    expect(office.reminders.size).toBe(before)
  }, 180_000)
})

describe("voting", () => {
  const ask = (id: string, request: string) => finished(id, "panel-desk", { request })

  it("asks three assessors the same question, alone, and goes with the majority", async () => {
    const unanimous = await ask("vote-yes", "Ben Okafor asks to pay INV-2041 later. May we allow it?")
    expect(unanimous).toMatchObject({
      status: "succeeded",
      output: { decision: "approve", count: "3 approve, 0 reject, 0 abstain" }
    })
    // Three independent runs of one agent in one round.
    expect(await delegations("vote-yes")).toEqual([
      "credit-assessor vote-yes.0.1",
      "credit-assessor vote-yes.0.2",
      "credit-assessor vote-yes.0.3"
    ])
    const split = await ask("vote-split", "Ben asks to pay later [split]")
    expect(split).toMatchObject({
      status: "succeeded",
      output: { decision: "approve", count: "2 approve, 1 reject, 0 abstain" }
    })
  }, 180_000)

  it("leaves a tie to a person and does not ask again", async () => {
    const tie = await ask("vote-tie", "Ben asks to pay later [tie]")
    expect(tie).toMatchObject({ status: "succeeded", output: { decision: "needs a human" } })
    expect(await delegations("vote-tie")).toHaveLength(3)
  }, 120_000)
})
