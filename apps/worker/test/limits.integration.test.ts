// Limits on the runs at work, end to end: ten runs of one job started the four ways a job starts (by hand, on a
// schedule, by a webhook, by another agent), over two API instances on one real Postgres, with the generic worker on a
// real Temporal server. The model is scripted and holds each answer until it is told to give it, so a run is at work
// for as long as the test wants, and how many are at once is counted where the work is done. Needs Docker.
import { a2aClient } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import {
  createApp,
  createHookApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  type Job,
  poolQueryable,
  PostgresStore
} from "@agent-platform/control-api"
import { type Postgres, startPostgres, startTemporal, type Temporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { ConfigProvider, Effect, Fiber } from "effect"
import { createHmac } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { program } from "../src/program"
import { keepHistory } from "./histories"

const TASK_QUEUE = "limits-test"
const HOOK_SECRET = "s3cret"

// ---- The model ----

/** Answers not given yet: a run each, which is at work until its answer is given. */
const open: Array<{ job: string; answer: () => void }> = []
/** The most that were open at once, for a job and for all. */
const peak = new Map<string, number>()
const seen: string[] = []

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const [system, user] = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.map((m) =>
      m.content
    ) as [string, string]
    const { job } = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
    const say = (name: string, args: Record<string, unknown>) => {
      response.setHeader("content-type", "application/json")
      response.end(JSON.stringify({
        choices: [{
          finish_reason: "tool_calls",
          message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
        }],
        usage: { prompt_tokens: 11, completion_tokens: 3 }
      }))
    }
    if (system.includes("Talk with the person") && !user.includes("<user_message step=")) {
      return say("ask_user", { note_to_self: "not said", message: "Which one?" })
    }
    seen.push(job)
    open.push({ job, answer: () => say("finish_run", { answer: "done" }) })
    for (const [who, n] of [[job, open.filter((o) => o.job === job).length], ["all", open.length]] as const) {
      peak.set(who, Math.max(peak.get(who) ?? 0, n))
    }
  })
})
/** Gives the answer that has been held longest. */
const release = () => open.shift()?.answer()

// ---- The platform: two API instances behind one address, as behind a load balancer ----

const auth = new DevAuthenticator("test", demoUsers)
const scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], concurrentRuns: 4, a2aClients: { ordering: "a2a-ordering" } } }
} as const

let postgres: Postgres
let temporal: Temporal
let connection: Connection
let client: Client
let worker: Fiber.Fiber<unknown, unknown>
let specs = ""
const pools: pg.Pool[] = []
const apps: Array<ReturnType<typeof createApp>> = []
const hookApps: Array<ReturnType<typeof createHookApp>> = []
const servers: Array<ReturnType<typeof serve>> = []
const timers: NodeJS.Timeout[] = []
/** The events now being handed on. */
let delivering: Promise<unknown> = Promise.resolve()
let hookUrl = ""
/** While set, no API instance answers a worker. */
let away = false

/** Each request goes to the next instance. */
const balanced = (instances: ReadonlyArray<{ fetch: (r: Request) => Response | Promise<Response> }>) => {
  let n = 0
  return new Promise<string>((resolve) => {
    const server = serve({
      fetch: (r: Request) =>
        away && new URL(r.url).pathname.startsWith("/internal")
          ? new Response("away", { status: 503 })
          : instances[n++ % instances.length]!.fetch(r),
      port: 0,
      hostname: "127.0.0.1"
    }, (i) => resolve(`http://127.0.0.1:${i.port}`))
    servers.push(server)
  })
}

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

const jobs: Job[] = []
const jobOf = (over: Record<string, unknown>) =>
  Effect.runPromise(decodeJob({
    tenant: "acme",
    name: String(over.id),
    description: "Held to a limit",
    agentId: "clerk",
    input: { job: over.id as string },
    manual: true,
    ...over
  }))

beforeAll(async () => {
  ;[postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
  const input = { note: "string" }
  jobs.push(
    await jobOf({
      id: "everyway",
      concurrentRuns: 3,
      schedule: { every: "365d", overlap: "allow_all" },
      push: { eventType: "com.example.made", secret: "made", input, ratePerMinute: 600, maxConcurrent: 50 },
      a2a: { clients: ["ordering"], input, ratePerMinute: 600, maxConcurrent: 50 }
    }),
    await jobOf({ id: "other" }),
    await jobOf({ id: "chat", agentId: "talker", concurrentRuns: 1 })
  )

  const url = await postgres.database()
  const secrets = staticSecrets({ made: [HOOK_SECRET], "a2a-ordering": ["ordering-token"] })
  for (const first of [true, false]) {
    const pool = new pg.Pool({ connectionString: url, max: 8 })
    pool.on("error", () => {})
    pools.push(pool)
    const store = new PostgresStore(poolQueryable(pool))
    if (first) await Effect.runPromise(store.ensureSchema())
    const controller = await createTemporalController(temporal.address, TASK_QUEUE)
    const app = createApp({
      store,
      auth,
      devAuth: auth,
      controller,
      jobs,
      scopes: scopes as never,
      ingestToken: "ingest"
    })
    apps.push(app)
    hookApps.push(createHookApp({
      jobs,
      store: app.store,
      controller,
      secrets,
      scopes: scopes as never,
      run: app.run,
      a2a: { api: app.runApi }
    }))
  }
  // What the server does on its timers: one instance at a time hands on the events, one of which tells a run its turn.
  let busy = false
  timers.push(setInterval(() => {
    if (busy) return
    busy = true
    delivering = apps[turn++ % 2]!.deliverEvents().finally(() => (busy = false))
  }, 100))
  const apiUrl = await balanced(apps)
  hookUrl = await balanced(hookApps)

  specs = await mkdtemp(join(tmpdir(), "limits-specs-"))
  const spec = {
    id: "clerk",
    name: "Clerk",
    description: "Answers once",
    riskTier: "standard",
    instructions: "Answer.",
    tools: [],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
    model: { provider: "ollama", id: "stand-in" }
  }
  await writeFile(join(specs, "clerk.spec.json"), JSON.stringify(spec))
  await writeFile(
    join(specs, "talker.spec.json"),
    JSON.stringify({ ...spec, id: "talker", name: "Talker", instructions: "Talk with the person.", conversation: true })
  )
  connection = await Connection.connect({ address: temporal.address })
  client = new Client({ connection })
  const modelUrl = await new Promise<string>((resolve) =>
    model.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(model.address() as { port: number }).port}`))
  )
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    AGENTS_DIR: specs,
    OLLAMA_URL: modelUrl
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
  const views = async (): Promise<any[]> => ok("mia", "GET", "/api/jobs")
  await vi.waitFor(async () => expect((await views()).every((j) => j.agent !== undefined)).toBe(true), {
    timeout: 60_000,
    interval: 200
  })
  for (const j of await views()) {
    await ok("mia", "POST", `/api/jobs/${j.id}/admit`, {
      release: j.release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
  }
}, 600_000)

afterAll(async () => {
  for (const o of open) o.answer()
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  for (const t of timers) clearInterval(t)
  await delivering // or closing its API would cut it off
  for (const s of servers) s.close()
  model.close()
  await Promise.all(apps.map((a) => a.dispose()))
  await connection?.close()
  await Promise.all(pools.map((p) => p.end()))
  if (specs) await rm(specs, { recursive: true, force: true })
  await Promise.all([postgres?.stop(), temporal?.stop()])
}, 120_000)

const byHand = async (job: string, body: unknown = {}): Promise<string> =>
  (await ok("dave", "POST", `/api/jobs/${job}/run`, body)).runId
const byWebhook = async (n: number) => {
  const raw = JSON.stringify({
    specversion: "1.0",
    id: `evt-${n}`,
    source: "https://example.com",
    type: "com.example.made",
    data: { note: `event ${n}` }
  })
  const ts = String(Math.floor(Date.now() / 1000))
  const response = await fetch(`${hookUrl}/hooks/everyway`, {
    method: "POST",
    body: raw,
    headers: {
      "x-timestamp": ts,
      "x-signature-256": `sha256=${createHmac("sha256", HOOK_SECRET).update(`${ts}.${raw}`).digest("hex")}`,
      "content-type": "application/cloudevents+json"
    }
  })
  expect(response.status).toBe(202)
}
const byAgent = async (n: number) => {
  const caller = await a2aClient({
    cardUrl: `${hookUrl}/a2a/everyway/.well-known/agent-card.json`,
    token: "ordering-token"
  })
  await caller.send({ messageId: `call-${n}`, data: { note: `call ${n}` }, metadata: {} })
}
/** Its runs are named by the second they start in, so two within one second would be one. */
const bySchedule = async () => {
  await client.schedule.getHandle("job-everyway").trigger()
  await pause(1_100)
  await client.schedule.getHandle("job-everyway").trigger()
}

const runs = async (): Promise<Array<{ id: string; status: string; requester: string }>> =>
  ok("dave", "GET", "/api/runs")
const statusOf = async (id: string) => (await ok("dave", "GET", `/api/runs/${id}`)).run.status
const counted = async (status: string, of = "") =>
  (await runs()).filter((r) => r.status === status && r.id.includes(of)).length
const until = <A>(read: () => A | Promise<A>, timeout = 30_000) => expect.poll(read, { timeout, interval: 100 })
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe("limits on the runs at work", () => {
  it("holds ten runs of a job to its three, however they start, and runs them all", async () => {
    await Promise.all([
      ...[1, 2, 3].map(() => byHand("everyway")),
      ...[1, 2, 3].map(byWebhook),
      ...[1, 2].map(byAgent),
      bySchedule()
    ])
    await until(async () => [open.length, (await runs()).length]).toEqual([3, 10])
    await until(() => counted("queued")).toBe(7)
    expect(new Set((await runs()).map((r) => r.requester))).toEqual(
      new Set(["dave", "hook:everyway", "a2a:ordering", "schedule:everyway"])
    )
    await pause(1_000)
    expect(open.length).toBe(3) // and it stays so

    // Another job is not held up by them, until the tenant has its four.
    const other = [await byHand("other"), await byHand("other")]
    await until(() => open.length).toBe(4)
    await until(async () => (await Promise.all(other.map(statusOf))).sort()).toEqual(["queued", "running"])

    while ((await runs()).some((r) => r.status !== "succeeded")) {
      release()
      await pause(50)
    }
    expect(seen.filter((j) => j === "everyway")).toHaveLength(10)
    expect(peak.get("everyway")).toBe(3)
    expect(peak.get("all")).toBe(4)

    // The record says which of them waited, and a caller elsewhere is only told that the work goes on.
    const waited = (await Promise.all((await runs()).map(async (r) => ({
      id: r.id,
      turn: ((await ok("dave", "GET", `/api/runs/${r.id}`)).audit as Array<{ step: string; outcome: string }>)
        .find((e) => e.step === "turn")?.outcome
    })))).filter((r) => r.turn)
    expect(waited).toHaveLength(8)
    expect(new Set(waited.map((r) => r.turn))).toEqual(new Set(["granted after a wait"]))
    await keepHistory(client, waited.find((r) => r.id.startsWith("run-"))!.id, "waited-for-its-turn")
  }, 120_000)

  it("stops a run that waits, which never begins, and gives its turn to the next", async () => {
    const before = seen.length
    const first = await byHand("chat", { message: "a" })
    // A run that asks a person has given up its place, so the job's one place is free for the next.
    await until(() => statusOf(first)).toBe("waiting_input")
    const talk = async (id: string) => {
      const { reply } = await ok("dave", "GET", `/api/runs/${id}`)
      await ok("dave", "POST", `/api/runs/${id}/messages`, { text: "that one", question: reply.question })
    }
    await talk(first)
    await until(() => open.length).toBe(1)
    const stopped = await byHand("chat", { message: "b" })
    const next = await byHand("chat", { message: "c" })
    await until(async () => [await statusOf(stopped), await statusOf(next)]).toEqual(["queued", "queued"])
    // It has asked and was told to wait, so it is its wait that is stopped, not its start.
    await until(async () =>
      (await client.workflow.getHandle(stopped).fetchHistory()).events?.some((e) => e.timerStartedEventAttributes)
    ).toBe(true)
    await ok("dave", "POST", `/api/runs/${stopped}/kill`)
    await until(() => statusOf(stopped)).toBe("cancelled")
    // All its record holds is what it was given.
    expect((await ok("dave", "GET", `/api/runs/${stopped}`)).events.map((e: any) => e.kind)).toEqual(["input"])
    expect(await statusOf(next)).toBe("queued")
    release()
    await until(() => statusOf(first)).toBe("succeeded")
    await until(() => statusOf(next)).toBe("waiting_input")
    await talk(next)
    await until(() => open.length).toBe(1)
    release()
    await until(() => statusOf(next)).toBe("succeeded")
    expect(seen.length).toBe(before + 2)
    await keepHistory(client, stopped, "stopped-while-waiting-for-its-turn")
  }, 120_000)

  it("starts what waited once the API is back from an outage", async () => {
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => byHand("other")))
    await until(() => open.length).toBe(4)
    await until(() => counted("queued")).toBe(1)
    away = true
    release() // nothing can be written of it now, so its place is not free yet
    await pause(3_000)
    expect(await counted("queued")).toBe(1)
    away = false
    while ((await Promise.all(all.map(statusOf))).some((s) => s !== "succeeded")) {
      release()
      await pause(50)
    }
    expect(peak.get("all")).toBe(4)
  }, 120_000)
})
