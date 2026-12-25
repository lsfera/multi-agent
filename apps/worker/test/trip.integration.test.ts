// A team of agents on a real job, end to end: the control API on a real Postgres, the generic worker on a real Temporal
// server, the travel demo's API over HTTP, and two MCP servers we did not write, in containers. The team runs as it
// ships in tenants/acme. Only the model is scripted, and a stand-in answers for the public holidays API with an answer
// recorded from it, so nothing outside the machine is called. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"

import { tenantQueue } from "@agent-platform/arc-runtime"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPluginCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail
} from "@agent-platform/control-api"
import {
  type Postgres,
  startPostgres,
  startTemporal,
  startTimeServer,
  startTripDirectory,
  type Temporal,
  tripCatalogRoot
} from "@agent-platform/testing"
import { travelApi } from "@agent-platform/travel-example"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

const TASK_QUEUE = "trip-test"
const root = new URL("../../../", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, root), "utf8"))

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
    })
  )

const travel = travelApi()
/** While set, an invoice asked for waits for it. */
let held: Promise<void> | undefined
let reached = () => {}
const serveTravel = travel.server.listeners("request")[0] as (...args: unknown[]) => void
travel.server.removeAllListeners("request")
travel.server.on("request", async (request, response) => {
  if (held && request.method === "POST") {
    reached()
    await held
  }
  serveTravel(request, response)
})

const asked: string[] = []
let recorded = ""
const holidays = createServer((request, response) => {
  asked.push(request.url ?? "")
  response.setHeader("content-type", "application/json")
  response.end(recorded)
})

// ---- The model, as one that follows its instructions would act ----

type Call = [string, Record<string, unknown>]
const note = { note_to_self: "as instructed" }

const taskInput = (user: string) => JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
/** What a tool answered at a step, read back from the prompt as a model reads it. */
const resultAt = (user: string, step: number) => {
  const found = new RegExp(`kind="tool_result" step="${step}">(.*?)</untrusted_data>`).exec(user)
  const result = JSON.parse(found![1]!)
  // An API's answer is text; what a team hands back is not.
  return typeof result.text === "string" ? JSON.parse(result.text) : result
}
const stepsSoFar = (user: string) => user.match(/^\d+\. /gm)?.length ?? 0

interface Handed {
  agent: string
  task: string
  status: string
  output?: { answer: string }
}
const handedBack = (user: string, step: number): Handed[] => resultAt(user, step).results
const answers = (user: string, step: number) => handedBack(user, step).map((r) => JSON.parse(r.output!.answer))
const hand = (tasks: Array<{ agent: string; task: unknown }>): Call => [
  "delegate",
  { ...note, tasks: tasks.map((t) => ({ agent: t.agent, task: JSON.stringify(t.task) })) }
]

const lead = (user: string): Call => {
  // A chat's opening message is what the person said, not task input.
  const business = user.includes("In business class")
  switch (stepsSoFar(user)) {
    case 0:
      return hand([{ agent: "scout", task: { travellers: ["Ana", "Ben"], city: "Melbourne", month: 4 } }])
    case 1: {
      const [found] = answers(user, 1)
      return hand(found.travellers.map((t: { name: string; homeCity: string; cabin: string }) => ({
        agent: "fares",
        task: {
          name: t.name,
          from: t.homeCity,
          to: found.city,
          date: found.date,
          cabin: business ? "business" : t.cabin
        }
      })))
    }
    case 2:
      return hand(answers(user, 2).map((flight) => ({ agent: "billing", task: flight })))
    default: {
      const billed = handedBack(user, 3).map((r) => `${JSON.parse(r.task).name}: ${r.status}`)
      const unchecked = handedBack(user, 2).some((r) => r.output?.answer.includes("could not check"))
      return ["finish_run", {
        answer: `${billed.join(", ")}${unchecked ? "; arrival times could not be checked" : ""}`
      }]
    }
  }
}

const scout = (user: string): Call => {
  const { travellers, city, month } = JSON.parse(taskInput(user).task)
  const step = stepsSoFar(user)
  if (step < travellers.length) return ["directory__findTraveller", { ...note, name: travellers[step] }]
  if (step === travellers.length) return ["travel__listEvents", { ...note, city, month }]
  if (step === travellers.length + 1) {
    return ["holidays__get_api_v4_Holidays_countryCode_year", { ...note, countryCode: "AU", year: 2027 }]
  }
  const event = resultAt(user, travellers.length + 1).events.find((e: { name: string }) => e.name === "Yarra Jazz Week")
  const date = new Date(`${event.starts}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - 1)
  const field = (at: number, name: string) =>
    new RegExp(`${name}[\\\\"]*:[\\\\"]*([A-Za-z]+)`).exec(JSON.stringify(resultAt(user, at)))![1]
  return ["finish_run", {
    answer: JSON.stringify({
      city,
      date: date.toISOString().slice(0, 10),
      travellers: travellers.map((name: string, i: number) => ({
        name,
        homeCity: field(i + 1, "homeCity"),
        cabin: field(i + 1, "cabin")
      }))
    })
  }]
}

const fares = (user: string): Call => {
  const { name, from, to, date, cabin } = JSON.parse(taskInput(user).task)
  const step = stepsSoFar(user)
  if (step === 0) return ["travel__searchFlights", { ...note, from, to, date }]
  if (step === 1) {
    return ["time__convertTime", {
      ...note,
      source_timezone: "Pacific/Auckland",
      time: "07:10",
      target_timezone: "Australia/Melbourne"
    }]
  }
  const flight = resultAt(user, 1).flights
    .filter((f: { cabin: string }) => f.cabin === cabin)
    .sort((a: { price: number }, b: { price: number }) => a.price - b.price)[0]
  const checked = user.includes("time_difference")
  return ["finish_run", {
    answer: JSON.stringify({
      name,
      flightId: flight.id,
      price: flight.price,
      ...(checked ? {} : { note: "could not check the arrival time" })
    })
  }]
}

const billing = (user: string): Call => {
  const { name, flightId, price } = JSON.parse(taskInput(user).task)
  switch (stepsSoFar(user)) {
    case 0:
      return ["travel__createInvoice", { ...note, flightId, amount: price, travellerName: name }]
    case 1:
      return ["trips__register", { ...note, traveller: name, flight_id: flightId, price }]
    default:
      return ["finish_run", { answer: resultAt(user, 1).url }]
  }
}

/** A lead for the bounds: it hands a writer, which has no tools, more than it should. */
const boss = (user: string): Call => {
  const request = String(taskInput(user).message)
  if (request === "long") {
    if (stepsSoFar(user) === 0) {
      return hand(Array.from({ length: 5 }, (_, i) => ({ agent: "writer", task: { i, long: "y".repeat(2_000) } })))
    }
    return ["finish_run", { answer: String(handedBack(user, 1).filter((r) => r.status === "succeeded").length) }]
  }
  if (request === "stranger") {
    return stepsSoFar(user) === 0
      ? hand([{ agent: "billing", task: {} }])
      : ["finish_run", { answer: "Nobody else to ask" }]
  }
  return hand(Array.from({ length: request === "tight" ? 2 : 5 }, (_, i) => ({ agent: "writer", task: { i } })))
}

/** The two fare searches are answered only once both have been asked, so a team that ran them in turn would stop. */
const waiting: Array<() => void> = []
let together = 0
const bothAsked = () =>
  new Promise<void>((resolve) => {
    waiting.push(resolve)
    if (waiting.length < 2) return
    together += 1
    waiting.splice(0).forEach((go) => go())
  })

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", async () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const role = system.includes("You arrange a trip")
      ? lead
      : system.includes("You find the facts a trip needs")
      ? scout
      : system.includes("You search flights for one traveller")
      ? fares
      : system.includes("You invoice one traveller's flight")
      ? billing
      : system.includes("You are the boss")
      ? boss
      : (u: string): Call => ["finish_run", { answer: u.includes("yyyy") ? "z".repeat(2_000) : "written" }]
    if (role === fares && stepsSoFar(user) === 0) await bothAsked()
    const [name, args] = role(user)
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
let directory: Awaited<ReturnType<typeof startTripDirectory>>
let clock: Awaited<ReturnType<typeof startTimeServer>>
let pool: pg.Pool
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let client: Client
let connection: Connection
let worker: Fiber.Fiber<unknown, unknown>
let agentsFolder = ""
const folders: string[] = []

const folder = async () => {
  const made = await mkdtemp(join(tmpdir(), "trip-"))
  folders.push(made)
  return made
}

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
const until = (runId: string, status: string) =>
  expect.poll(async () => (await call("dave", "GET", `/api/runs/${runId}`)).body.run?.status, { timeout: 60_000 })
    .toBe(status)

const start = (workflowId: string, message: string, extra: Record<string, unknown> = {}) =>
  client.workflow.start("agentRun", {
    taskQueue: tenantQueue(TASK_QUEUE, "acme"),
    workflowId,
    args: [{ agentId: "trip-desk", tenant: "acme", requester: "dave", input: { message }, ...extra }]
  })

const REQUEST = "Ana and Ben are going to the Yarra Jazz Week in Melbourne. Find them flights and invoice them."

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

const invoiced = () => [...travel.invoices.values()].map((i) => `${i.travellerName}|${i.flightId}|${i.amount}`).sort()

beforeAll(async () => {
  ;[postgres, temporal, directory, clock] = await Promise.all([
    startPostgres(),
    startTemporal(),
    startTripDirectory(),
    startTimeServer()
  ])
  recorded = await readFile(new URL("fixtures/nager-au-2027.json", import.meta.url), "utf8")
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())

  // The reviewed entries as they are, at the addresses the containers got.
  const catalog = await folder()
  // The public server of the live demo is not called here: nothing listens at the address it gets, and it is never dialled.
  const at = [["trip-directory", directory.url], ["time", clock.url], ["skiplagged", "http://127.0.0.1:9/mcp"]] as const
  for (const [id, url] of at) {
    await mkdir(join(catalog, id))
    const entry = JSON.parse(await readFile(join(tripCatalogRoot, id, "entry.json"), "utf8"))
    await writeFile(join(catalog, id, "entry.json"), JSON.stringify({ ...entry, hosted: { url } }))
    await writeFile(join(catalog, id, "manifest.json"), await readFile(join(tripCatalogRoot, id, "manifest.json")))
  }

  const agents = agentsFolder = await folder()
  const scripted = { provider: "ollama", id: "stand-in" }
  for (const id of ["trip-desk", "scout", "fares", "billing"]) {
    const spec = await json(`tenants/acme/agents/${id}.spec.json`)
    await writeFile(join(agents, `${id}.spec.json`), JSON.stringify({ ...spec, model: scripted }))
  }
  const plain = {
    riskTier: "standard",
    tools: [],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 8, approvalTimeoutMs: 60_000 },
    model: scripted
  }
  for (
    const spec of [
      { ...plain, id: "writer", name: "Writer", description: "Writes", instructions: "Write what you are asked." },
      {
        ...plain,
        id: "boss",
        name: "Boss",
        description: "Delegates",
        instructions: "You are the boss.",
        team: ["writer"]
      },
      {
        ...plain,
        id: "thrifty",
        name: "Thrifty boss",
        description: "Delegates on a budget",
        instructions: "You are the boss.",
        team: ["writer"],
        limits: { ...plain.limits, maxTotalTokens: 40 }
      },
      {
        ...plain,
        id: "broke",
        name: "Broke boss",
        description: "Has nothing left once it asks",
        instructions: "You are the boss.",
        team: ["writer"],
        limits: { ...plain.limits, maxTotalTokens: 10 }
      }
    ]
  ) await writeFile(join(agents, `${spec.id}.spec.json`), JSON.stringify(spec))

  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    scopes: {
      levels: ["organization", "tenant"],
      organization: {},
      tenants: { acme: { teams: [], secrets: [], hookSecrets: [] } }
    },
    plugins: await Effect.runPromise(loadPluginCatalog(catalog, staticSecrets({})))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })

  const { documentFile, baseUrl: _, ...integration } = (await json("agents/examples/travel/demo.json")).integration
  await ok("carol", "POST", "/api/integrations", {
    ...integration,
    baseUrl: await listen(travel.server),
    document: await json(`agents/examples/travel/${documentFile}`)
  })
  const text = (name: string, type: string) => ({ name, in: "path", required: true, schema: { type } })
  await ok("carol", "POST", "/api/integrations", {
    id: "holidays",
    baseUrl: await listen(holidays),
    document: {
      openapi: "3.0.0",
      info: { title: "Holidays" },
      paths: {
        "/api/v4/Holidays/{countryCode}/{year}": {
          get: {
            operationId: "get_api_v4_Holidays_countryCode_year",
            parameters: [text("countryCode", "string"), text("year", "integer")]
          }
        }
      }
    },
    operations: (await json("agents/examples/holidays/demo.json")).integration.operations
  })
  for (const plugin of await ok("carol", "GET", "/api/plugins")) {
    const manifest = JSON.parse(await readFile(join(catalog, plugin.id, "manifest.json"), "utf8"))
    await ok("carol", "POST", `/api/plugins/${plugin.id}/grant`, {
      entryHash: plugin.hash,
      tools: manifest.tools.map((t: { name: string }) => t.name),
      reason: "the trip desk uses it"
    })
  }

  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection })
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: agents,
    CATALOG_DIR: catalog,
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
  holidays.close()
  travel.server.close()
  await app?.dispose()
  await connection?.close()
  await pool?.end()
  await Promise.all(folders.map((d) => rm(d, { recursive: true, force: true })))
  await Promise.all([postgres?.stop(), temporal?.stop(), directory?.stop(), clock?.stop()])
}, 120_000)

describe("a team trip", () => {
  it("is arranged by the team, each invoice and registration approved by someone else", async () => {
    const run = await start("trip", REQUEST)
    // The two billing runs are the third round's: one per traveller, at the same time.
    const [ana, ben] = ["trip.2.1", "trip.2.2"] as const
    expect(invoiced()).toEqual([])
    for (const member of [ana, ben]) {
      const invoice = await decide(member, true)
      expect(invoice).toMatchObject({ tool: "travel.createInvoice" })
    }
    for (const member of [ana, ben]) {
      expect(await decide(member, true)).toMatchObject({ tool: "trips.register" })
    }
    expect(await run.result()).toMatchObject({ status: "succeeded" })
    expect((await run.result() as any).output.answer).toBe("Ana: succeeded, Ben: succeeded")
    await keepHistory(client, "trip", "team-approved")
    await keepHistory(client, "trip.2.1", "member-approved-twice")

    // One invoice each, economy, at the API's own prices, to the event's city the day before it.
    expect(invoiced()).toEqual([
      expect.stringMatching(/^Ana\|FL-auckland-melbourne-2027-04-18-1\|\d+$/),
      expect.stringMatching(/^Ben\|FL-perth-melbourne-2027-04-18-1\|\d+$/)
    ])
    expect(await directory.trips()).toEqual(invoiced())
    // The day was checked against the holidays of the event's country.
    expect(asked).toContain("/api/v4/Holidays/AU/2027")
    expect(JSON.parse(recorded).map((h: { date: string }) => h.date)).not.toContain("2027-04-18")
    // The two fare searches were asked for together.
    expect(together).toBe(1)

    // The lead's record leads to every member's run.
    const members = (await detail("trip")).events.flatMap((e) => e.kind === "delegation" ? e.tasks : [])
    expect(members.map((m) => `${m.agent} ${m.runId}`)).toEqual([
      "scout trip.0.1",
      "fares trip.1.1",
      "fares trip.1.2",
      "billing trip.2.1",
      "billing trip.2.2"
    ])
    for (const m of members) {
      expect((await detail(m.runId)).run).toMatchObject({ agentId: m.agent, requester: "dave", parent: "trip" })
    }
  }, 180_000)

  it("says which traveller was not invoiced when a person rejects one", async () => {
    travel.invoices.clear()
    const run = await start("rejected", REQUEST)
    await decide("rejected.2.2", false)
    await decide("rejected.2.1", true)
    await decide("rejected.2.1", true)
    expect((await run.result() as any).output.answer).toBe("Ana: succeeded, Ben: rejected")
    await keepHistory(client, "rejected", "team-one-rejected")
    await keepHistory(client, "rejected.2.2", "member-rejected")
    expect(invoiced()).toEqual([expect.stringMatching(/^Ana\|/)])
  }, 180_000)

  it("never invoices a fare above the tenant's cap", async () => {
    travel.invoices.clear()
    const run = await start("business", `${REQUEST} In business class.`)
    expect((await run.result() as any).output.answer).toBe("Ana: denied, Ben: denied")
    expect(invoiced()).toEqual([])
    expect((await detail("business.2.1")).approvals).toEqual([])
  }, 120_000)

  it("stops its members when it is stopped", async () => {
    travel.invoices.clear()
    const run = await start("stopped", REQUEST)
    await until("stopped.2.1", "waiting_approval")
    await until("stopped.2.2", "waiting_approval")
    await ok("dave", "POST", "/api/runs/stopped/end")
    expect(await run.result()).toMatchObject({ status: "cancelled" })
    await keepHistory(client, "stopped", "team-stopped")
    await until("stopped.2.1", "cancelled")
    await until("stopped.2.2", "cancelled")
    await keepHistory(client, "stopped.2.1", "member-stopped-while-waiting")
    expect(invoiced()).toEqual([])
  }, 120_000)

  it("when stopped while a member writes, waits for the write and records what happened", async () => {
    travel.invoices.clear()
    const run = await start("midway", REQUEST)
    await until("midway.2.1", "waiting_approval")
    await until("midway.2.2", "waiting_approval")
    let release = () => {}
    held = new Promise((resolve) => (release = resolve))
    const arrived = new Promise<void>((resolve) => (reached = resolve))
    try {
      await decide("midway.2.1", true)
      await arrived
      await ok("dave", "POST", "/api/runs/midway/end")
      await new Promise((r) => setTimeout(r, 500))
      release()
      expect(await run.result()).toMatchObject({ status: "cancelled" })
      await until("midway.2.1", "cancelled")
      expect(invoiced()).toHaveLength(1)
      expect((await detail("midway.2.1")).audit.map((a) => `${a.step} ${a.outcome}`))
        .toContain("tool:travel.createInvoice ok")
    } finally {
      held = undefined
      release()
    }
  }, 120_000)

  it("in a trial, reads for real and stops at the first write of a member", async () => {
    travel.invoices.clear()
    const before = await directory.trips()
    const run = await start("tried", REQUEST, { trial: {} })
    expect(await run.result()).toMatchObject({ status: "would_write" })
    await keepHistory(client, "tried", "team-trial-stops-at-a-write")
    expect((await detail("tried.2.1")).events.at(-1)).toMatchObject({ kind: "would_write" })
    expect(invoiced()).toEqual([])
    expect(await directory.trips()).toEqual(before)
  }, 120_000)

  it("goes on without what a server that is down would have told it", async () => {
    travel.invoices.clear()
    clock.cut(true)
    try {
      const run = await start("offline", REQUEST)
      for (const member of ["offline.2.1", "offline.2.2", "offline.2.1", "offline.2.2"]) await decide(member, true)
      expect((await run.result() as any).output.answer)
        .toBe("Ana: succeeded, Ben: succeeded; arrival times could not be checked")
      expect(invoiced()).toHaveLength(2)
    } finally {
      clock.cut(false)
    }
  }, 180_000)
})

describe("a team as a job", () => {
  const job = async () => (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === "trip")
  const admit = async () => {
    const { release } = await job()
    await ok("mia", "POST", "/api/jobs/trip/admit", { release, view: ["operator"], edit: [], run: ["operator"] })
  }

  it("is admitted with its members, runs under that release, and is stale once a member changes", async () => {
    travel.invoices.clear()
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: "trip",
      name: "Arrange the trip",
      agentId: "trip-desk",
      input: {},
      manual: true
    })
    // Every member's worker has announced it.
    await expect.poll(async () => (await job()).agent?.team?.map((m: { id: string }) => m.id), { timeout: 30_000 })
      .toEqual(["scout", "fares", "billing"])
    await admit()
    const { runId } = await ok("dave", "POST", "/api/jobs/trip/run", { message: REQUEST })
    for (const member of ["2.1", "2.2", "2.1", "2.2"]) await decide(`${runId}.${member}`, true)
    await until(runId, "succeeded")
    expect(invoiced()).toHaveLength(2)

    const admitted = (await job()).release
    const scoutFile = join(agentsFolder, "scout.spec.json")
    const scoutSpec = JSON.parse(await readFile(scoutFile, "utf8"))
    await writeFile(scoutFile, JSON.stringify({ ...scoutSpec, instructions: `${scoutSpec.instructions} Be brief.` }))
    await expect.poll(async () => (await job()).admission.status, { timeout: 60_000 }).toBe("stale")
    expect((await job()).release).not.toBe(admitted)
    expect((await call("dave", "POST", "/api/jobs/trip/run", { message: REQUEST })).status).toBe(403)
  }, 240_000)
})

describe("the bounds of delegating", () => {
  const boss_ = (agentId: string, workflowId: string, message: string) =>
    client.workflow.execute("agentRun", {
      taskQueue: tenantQueue(TASK_QUEUE, "acme"),
      workflowId,
      args: [{ agentId, tenant: "acme", requester: "dave", input: { message } }]
    })

  it("shows the lead every member's status, however long the tasks and answers", async () => {
    expect(await boss_("boss", "long", "long")).toMatchObject({ status: "succeeded", output: { answer: "5" } })
  }, 60_000)

  it("starts nobody once the call that asked has spent the budget", async () => {
    expect(await boss_("broke", "broke", "tight")).toMatchObject({ status: "budget_exceeded" })
    expect((await detail("broke")).events.some((e) => e.kind === "delegation")).toBe(false)
  }, 60_000)

  it("hands nothing to an agent outside the team", async () => {
    expect(await boss_("boss", "stranger", "stranger")).toMatchObject({ status: "succeeded" })
    expect((await detail("stranger")).events.some((e) => e.kind === "delegation")).toBe(false)
  }, 60_000)

  it("starts no more than twenty member runs", async () => {
    expect(await boss_("boss", "many", "many")).toMatchObject({ status: "budget_exceeded" })
    const handed = (await detail("many")).events.flatMap((e) => e.kind === "delegation" ? e.tasks : [])
    expect(handed).toHaveLength(20)
  }, 90_000)

  it("counts what members spend against the lead's budget", async () => {
    expect(await boss_("thrifty", "tight", "tight")).toMatchObject({ status: "budget_exceeded" })
    expect((await detail("tight")).events.flatMap((e) => e.kind === "delegation" ? e.tasks : [])).toHaveLength(2)
  }, 60_000)
})
