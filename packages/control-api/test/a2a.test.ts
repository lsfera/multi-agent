import { a2aClient, isBusy } from "@agent-platform/arc-a2a"
import { type SecretStore, staticSecrets } from "@agent-platform/arc-config"
import { serve } from "@hono/node-server"
import { Clock, Effect, ManagedRuntime } from "effect"
import { TestClock } from "effect/testing"
import { createHash } from "node:crypto"
import { afterEach, describe, expect, it } from "vitest"
import { createApp, createHookApp, decodeJob, demoUsers, DevAuthenticator, type Scopes, TokenBuckets } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { JobView, Run } from "../src/domain/types"
import { createA2aRoutes } from "../src/edge/a2a"
import type { Store } from "../src/store/store"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// Inbound A2A: who may call an admitted job, what a call starts, and what its caller can see. A standard client
// against the hook app; the store is a real Postgres and the runs are reported by hand, as a worker would.

const job = {
  id: "stock-check",
  tenant: "acme",
  name: "Check stock",
  description: "Says what is in stock",
  agentId: "stock",
  input: { question: "in stock?" },
  manual: false,
  a2a: { clients: ["ordering"], input: { sku: "string" }, ratePerMinute: 100, maxConcurrent: 2 }
}
const other = {
  ...job,
  id: "other-job",
  a2a: { ...job.a2a, clients: ["ordering", "audit"] }
}
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: {
    acme: { teams: [], secrets: [], a2aClients: { ordering: "a2a-ordering", audit: "a2a-audit" } },
    globex: { teams: [], secrets: [], a2aClients: { ordering: "a2a-globex" } }
  }
}
const secrets = staticSecrets({
  "a2a-ordering": ["ordering-token", "ordering-next"],
  "a2a-audit": ["audit-token"],
  "a2a-globex": ["globex-token"]
})

// Each test's database connections are let go when it ends: the run's Postgres takes a limited number, for all files.
const stores: Array<() => Promise<unknown>> = []
afterEach(() => Promise.all(stores.splice(0).map((close) => close())))

const setup = async (
  { wrap = (s) => s, keys = secrets, clock, ratePerMinute = job.a2a.ratePerMinute, tenant = job.tenant, ...a2a }: {
    /** Whose the jobs are. */
    tenant?: string
    waitMs?: number
    listsPerMinute?: number
    getsPerMinute?: number
    /** The jobs' own limit of new calls. */
    ratePerMinute?: number
    /** The clock the A2A server reads, in place of the machine's. */
    clock?: Clock.Clock
    maxWaiting?: number
    waitingPerClient?: number
    wrap?: (s: Store) => Store
    keys?: SecretStore
  } = {}
) => {
  const { close, store } = await freshStore({ sample: true })
  stores.push(close)
  // The demo's users have no manager in globex.
  const manager = tenant === job.tenant ? "mia" : "gina"
  const devAuth = new DevAuthenticator("test-secret", [
    ...demoUsers,
    { id: "gina", tenant: tenantId("globex"), roles: ["manager"], displayName: "Gina (manager)" }
  ])
  const { controller, probe } = await freshTemporal()
  const jobs = await Promise.all(
    [job, other].map((j) => Effect.runPromise(decodeJob({ ...j, tenant, a2a: { ...j.a2a, ratePerMinute } })))
  )
  const app = createApp({ store: wrap(store), auth: devAuth, devAuth, controller, jobs, scopes, ingestToken: "ingest" })
  const hooks = createHookApp({
    jobs,
    store: app.store,
    controller,
    secrets: keys,
    scopes,
    run: app.run,
    health: app.health,
    a2a: {
      api: clock ? (program) => app.runApi(Effect.provideService(program, Clock.Clock, clock)) : app.runApi,
      ...a2a
    }
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const registered = await app.request("/internal/agents", {
    method: "POST",
    headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
    body: JSON.stringify({
      tenant,
      id: "stock",
      name: "Stock",
      description: "Stock",
      riskTier: "standard",
      specHash: "sha256:stock",
      tools: [],
      limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
    })
  })
  expect(registered.status).toBe(200)
  const admit = async (id = "stock-check") => {
    const jobs = await (await call("GET", "/api/jobs", manager)).json() as JobView[]
    const { release } = jobs.find((j) => j.id === id)!
    const res = await call("POST", `/api/jobs/${id}/admit`, manager, { release, view: [], edit: [], run: [] })
    expect(res.status).toBe(200)
  }
  const fetchImpl =
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      hooks.request(new Request(input, init))) as typeof fetch
  const client = (token = "ordering-token", id = "stock-check") =>
    a2aClient({ cardUrl: `http://peer.test/a2a/${id}/.well-known/agent-card.json`, token, fetchImpl })
  const cardStatus = async (token: string, id = "stock-check") =>
    (await hooks.request(`/a2a/${id}/.well-known/agent-card.json`, {
      headers: { authorization: `Bearer ${token}` }
    })).status
  const send = (messageId = "m-1", metadata: Record<string, unknown> = {}) => ({
    messageId,
    data: { sku: "A-1", extra: "dropped" },
    metadata
  })
  /** What the worker would report of a run. */
  const report = (id: string, over: Partial<Run>) =>
    Effect.runPromise(
      Effect.flatMap(store.getRun(runId(id)), (r) => store.upsertRun({ ...r!, ...over }))
    )
  return { app, store, controller, probe, call, admit, client, cardStatus, send, report, hooks }
}
type Setup = Awaited<ReturnType<typeof setup>>

describe("who may call a job over A2A", () => {
  it("is no one until a manager admits it", async () => {
    const t = await setup()
    // The card can be read by a client the job names; a call is what needs the admission.
    expect(await t.cardStatus("ordering-token")).toBe(200)
    const client = await t.client()
    await expect(client.send(t.send())).rejects.toThrow("admission")
    await t.admit()
    expect((await client.send(t.send())).state).toBe("working")
  })

  it("is a client the job names, of its tenant, with that client's token", async () => {
    const t = await setup()
    await t.admit()
    expect(await t.cardStatus("")).toBe(401)
    expect(await t.cardStatus("wrong")).toBe(401)
    expect(await t.cardStatus("globex-token")).toBe(401)
    expect(await t.cardStatus("audit-token")).toBe(403) // a client of the tenant the job does not name
    expect(await t.cardStatus("ordering-next")).toBe(200) // the next token, while rotating
    expect(await t.cardStatus("ordering-token", "no-such-job")).toBe(401)
  })
})

describe("a call", () => {
  it("starts one run of the admitted release, with the declared fields only, and the same message again is the same task", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    const task = await client.send(t.send())
    expect(task).toMatchObject({ state: "working", status: "running" })
    expect(await t.probe.started()).toHaveLength(1)
    expect((await t.probe.started())[0]).toMatchObject({
      agentId: "stock",
      requester: "a2a:ordering",
      input: { question: "in stock?", sku: "A-1" },
      jobId: "stock-check",
      hops: 1,
      release: { agent: "sha256:stock" }
    })
    expect((await t.probe.started())[0]!.input).not.toHaveProperty("extra")
    expect((await client.send(t.send())).id).toBe(task.id)
    expect(await t.probe.started()).toHaveLength(1)
    expect((await client.get(task.id)).state).toBe("working")
  })

  it("passes on how far along it is and what the caller can spare", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    await client.send(t.send("m-3", { hops: 3, maxTokens: 500 }))
    expect((await t.probe.started())[0]).toMatchObject({ hops: 3, maxTotalTokens: 500 })
  })

  it("is refused past three hops, with a bad input and over the limit of runs going", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    await expect(client.send(t.send("m-4", { hops: 4 }))).rejects.toThrow("no more than 3")
    await expect(client.send(t.send("m-4", { hops: 0 }))).rejects.toThrow("whole numbers")
    await expect(client.send({ messageId: "m-4", data: { sku: 7 }, metadata: {} })).rejects.toThrow("sku: string")
    expect(await t.probe.started()).toHaveLength(0)
    await client.send(t.send("m-5"))
    await client.send(t.send("m-6"))
    await expect(client.send(t.send("m-7"))).rejects.toThrow("too many calls")
    expect((await client.send(t.send("m-6"))).state).toBe("working") // a repeat is not another run
  })
})

describe("the protocol", () => {
  const rpc = async (
    t: Awaited<ReturnType<typeof setup>>,
    params: object,
    { method = "SendMessage", query = "", token = "ordering-token", version }: {
      method?: string
      query?: string
      token?: string
      version?: string
    } = {}
  ) => {
    const res = await t.hooks.request(`/a2a/other-job${query}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, ...(version === undefined ? {} : { "a2a-version": version }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
    return await res.json() as { result?: { id?: string }; error?: { code: number } }
  }

  it("is told its version in the header or in the address, and the header is the one that counts", async () => {
    const t = await setup()
    await t.admit("other-job")
    const { id } = await (await t.client("ordering-token", "other-job")).send(t.send())
    const get = (over: { query?: string; version?: string }) => rpc(t, { id }, { method: "GetTask", ...over })
    for (const over of [{ version: "1.0.1" }, { query: "?A2A-Version=1.0" }, { query: "?a2a-version=1.0" }]) {
      expect((await get(over)).result?.id).toBe(id)
    }
    for (const over of [{}, { query: "?A2A-Version=0.3" }, { query: "?A2A-Version=1.0", version: "0.3" }]) {
      expect((await get(over)).error?.code).toBe(-32009)
    }
  })

  it("takes no message for a task, and tells a caller nothing of another's", async () => {
    const t = await setup()
    await t.admit("other-job")
    const { id } = await (await t.client("ordering-token", "other-job")).send(t.send())
    const more = { message: { messageId: "m-2", role: "ROLE_USER", parts: [{ data: { sku: "A-1" } }], taskId: id } }
    const version = "1.0"
    expect((await rpc(t, more, { version })).error?.code).toBe(-32004)
    expect((await rpc(t, more, { version, token: "audit-token" })).error?.code).toBe(-32001)
    await t.report(id, { status: "succeeded", outcome: "succeeded" })
    expect((await rpc(t, more, { version })).error?.code).toBe(-32004)
    expect(await t.probe.started()).toHaveLength(1)
  })
})

describe("a task", () => {
  it("says how the run stands, and gives its answer once it succeeded", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    const { id } = await client.send(t.send())
    await t.report(id, { status: "waiting_approval" })
    expect(await client.get(id)).toMatchObject({ state: "working", status: "waiting_approval" })
    await Effect.runPromise(t.store.appendRunEvent({
      id: `${id}:1:1:0`,
      runId: runId(id),
      ts: "2026-12-17T10:00:00.000Z",
      attempt: 1,
      step: 0,
      kind: "model",
      calls: [],
      proposal: { type: "finish", output: { answer: "3 left" } },
      durationMs: 5
    }))
    await t.report(id, { status: "succeeded", outcome: "succeeded" })
    expect(await client.get(id)).toMatchObject({ state: "completed", output: { answer: "3 left" } })
    await expect(client.cancel(id)).rejects.toThrow("has ended")
  })

  it.each([
    ["failed", "denied", "rejected"],
    ["failed", "rejected", "rejected"],
    ["failed", "escalated", "failed"],
    ["cancelled", "cancelled", "canceled"]
  ])("of a run ended %s/%s is %s, and keeps our own word for it", async (status, outcome, state) => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    const { id } = await client.send(t.send())
    await t.report(id, { status: status as Run["status"], outcome })
    expect(await client.get(id)).toMatchObject({ state, status: outcome })
  })

  it("is its caller's alone, and can be cancelled by it, also once the admission is gone", async () => {
    const t = await setup()
    await t.admit()
    await t.admit("other-job")
    const ordering = await t.client("ordering-token", "other-job")
    const { id } = await ordering.send(t.send())
    await expect((await t.client("audit-token", "other-job")).get(id)).rejects.toThrow("no such task")
    // Another job's address does not reach it either.
    await expect((await t.client()).get(id)).rejects.toThrow("no such task")
    await expect(ordering.get("run-1")).rejects.toThrow("no such task")

    expect((await t.call("DELETE", "/api/jobs/other-job/admit", "mia")).status).toBe(200)
    await expect(ordering.send(t.send("m-2"))).rejects.toThrow("admission")
    expect((await ordering.get(id)).state).toBe("working")
    await ordering.cancel(id)
    expect((await t.probe.signals(runId(id), "kill")).length).toBeGreaterThan(0)
  })
})

describe("listing tasks", () => {
  type Listed = {
    tasks: Array<{ id: string; contextId: string; status: { state: string; timestamp: string }; artifacts?: unknown }>
    nextPageToken: string
    pageSize: number
    totalSize: number
  }
  const post = (t: Awaited<ReturnType<typeof setup>>, method: string, params: object, job: string, token: string) =>
    t.hooks.request(`/a2a/${job}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })
  const rpc = async (
    t: Awaited<ReturnType<typeof setup>>,
    params: object = {},
    { job = "other-job", token = "ordering-token", method = "ListTasks" } = {}
  ) => await (await post(t, method, params, job, token)).json() as { result?: Listed; error?: { code: number } }
  const list = async (...args: Parameters<typeof rpc>) => (await rpc(...args)).result!
  const ids = (l: Listed) => l.tasks.map((x) => x.id)
  const answered = (t: Awaited<ReturnType<typeof setup>>, id: string) =>
    Effect.runPromise(t.store.appendRunEvent({
      id: `${id}:1:1:0`,
      runId: runId(id),
      ts: "2026-12-17T10:00:00.000Z",
      attempt: 1,
      step: 0,
      kind: "model",
      calls: [],
      proposal: { type: "finish", output: { answer: "3 left" } },
      durationMs: 5
    }))
  /** Two of the client's, the first ended with an answer and the second going. */
  const two = async () => {
    const t = await setup()
    await t.admit("other-job")
    const client = await t.client("ordering-token", "other-job")
    const first = await client.send(t.send("m-1"))
    const second = await client.send(t.send("m-2"))
    await answered(t, first.id)
    await t.report(first.id, { status: "succeeded", outcome: "succeeded" })
    return { t, client, first: first.id, second: second.id }
  }

  it("gives a caller its own tasks of this job, and nothing of anyone else's", async () => {
    const t = await setup()
    await t.admit()
    await t.admit("other-job")
    expect(await list(t)).toEqual({ tasks: [], nextPageToken: "", pageSize: 50, totalSize: 0 })
    const mine = await (await t.client("ordering-token", "other-job")).send(t.send())
    const audits = await (await t.client("audit-token", "other-job")).send(t.send())
    const otherJob = await (await t.client()).send(t.send())
    expect(ids(await list(t))).toEqual([mine.id])
    expect(ids(await list(t, {}, { token: "audit-token" }))).toEqual([audits.id])
    expect(ids(await list(t, {}, { job: "stock-check" }))).toEqual([otherJob.id])
    for (const contextId of [audits.id, otherJob.id, "theirs"]) {
      expect(await list(t, { contextId })).toMatchObject({ tasks: [], totalSize: 0 })
    }
    expect(ids(await list(t, { contextId: mine.id }))).toEqual([mine.id])
  })

  it("says since when each task has stood so, as GetTask does, the latest first, a page at a time", async () => {
    const { client, first, second, t } = await two()
    const all = await list(t)
    // The one that ended last, though it started first.
    expect(ids(all)).toEqual([first, second])
    for (const task of all.tasks) {
      expect(task.status.timestamp).toBe((await client.get(task.id)).at)
    }
    const run = (await Effect.runPromise(t.store.getRun(runId(first))))!
    expect(Date.parse(all.tasks[0]!.status.timestamp)).toBeGreaterThan(Date.parse(run.startedAt))
    const page = await list(t, { pageSize: 1 })
    expect(page).toMatchObject({ pageSize: 1, totalSize: 2 })
    expect(ids(page)).toEqual([first])
    const next = await list(t, { pageSize: 1, pageToken: page.nextPageToken })
    expect(next).toMatchObject({ nextPageToken: "", pageSize: 1, totalSize: 2 })
    expect(ids(next)).toEqual([second])
  })

  it("filters by state and by time", async () => {
    const { first, second, t } = await two()
    expect(ids(await list(t, { status: "TASK_STATE_COMPLETED" }))).toEqual([first])
    expect(ids(await list(t, { status: "TASK_STATE_WORKING" }))).toEqual([second])
    expect(await list(t, { status: "TASK_STATE_INPUT_REQUIRED" })).toMatchObject({ tasks: [], totalSize: 0 })
    expect((await list(t, { status: "TASK_STATE_UNSPECIFIED" })).totalSize).toBe(2)
    const [newest] = (await list(t)).tasks
    const since = newest!.status.timestamp
    expect(ids(await list(t, { statusTimestampAfter: since }))).toEqual([first])
    const later = new Date(Date.parse(since) + 1).toISOString()
    expect((await list(t, { statusTimestampAfter: later })).totalSize).toBe(0)
  })

  it("gives the answers only when they are asked for, and then 20 tasks a page at most", async () => {
    const { first, t } = await two()
    for (const task of (await list(t)).tasks) expect(task).not.toHaveProperty("artifacts")
    const answers = await list(t, { includeArtifacts: true, pageSize: 100 })
    expect(answers).toMatchObject({ pageSize: 20, totalSize: 2 })
    expect(answers.tasks).toMatchObject([
      { id: first, artifacts: [{ parts: [{ data: { answer: "3 left" } }] }] },
      { artifacts: [] }
    ])
    expect((await list(t, { pageSize: 100 })).pageSize).toBe(100)
  })

  it("refuses a page token it did not give, and whoever may not follow the job's tasks", async () => {
    const { first, t } = await two()
    const token = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const at = "2026-12-29T10:00:00.000Z"
    for (
      const pageToken of [
        "nonsense",
        token({ at, id: first }),
        token([at]),
        token(["yesterday", first]),
        token(["2026-02-30T10:00:00.000Z", first]),
        token(["0000-01-01T00:00:00.000Z", first]),
        token([at, "run-1"]),
        token([at, `a2a-stock-check-${"0".repeat(32)}`])
      ]
    ) expect((await rpc(t, { pageToken })).error?.code).toBe(-32602)
    // A token made up for another's tasks still lists only one's own.
    const made = await list(t, { pageToken: token(["9999-01-01T00:00:00.000Z", first]) }, { token: "audit-token" })
    expect(made).toMatchObject({ tasks: [], totalSize: 0 })
    for (const [wrong, status] of [["", 401], ["wrong", 401], ["globex-token", 401]] as const) {
      expect((await post(t, "ListTasks", {}, "other-job", wrong)).status).toBe(status)
    }
    // A client of the tenant that this job does not name.
    expect((await rpc(t, {}, { job: "stock-check", token: "audit-token" })).error?.code).toBe(-32001)
  })
})

describe("reading tasks too often", () => {
  const BUSY = "busy: rate limit: try again shortly"
  type Said = { error?: { message: string } }
  const rpc = async (
    t: Setup,
    method: "GetTask" | "ListTasks" | "SendMessage",
    params: object = {},
    { job = "other-job", token = "ordering-token" } = {}
  ) =>
    await (await t.hooks.request(`/a2a/${job}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "a2a-version": "1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    })).json() as Said
  const said = async (answer: Promise<Said>) => (await answer).error?.message ?? "ok"

  /** An API that reads a clock the test moves, with a note of what is read of tasks from its store. */
  const limited = async (options: Parameters<typeof setup>[0]) => {
    const time = ManagedRuntime.make(TestClock.layer())
    stores.push(() => time.dispose())
    await time.runPromise(TestClock.setTime(Date.now()))
    const reads: string[] = []
    const t = await setup({
      ...options,
      clock: await time.runPromise(Clock.Clock),
      wrap: (s) => ({
        ...s,
        getRun: (id) => (reads.push("getRun"), s.getRun(id)),
        listA2aTasks: (query) => (reads.push("listA2aTasks"), s.listA2aTasks(query)),
        listRunEvents: (id) => (reads.push("listRunEvents"), s.listRunEvents(id))
      })
    })
    await t.admit("other-job")
    const client = await t.client("ordering-token", "other-job")
    const later = (seconds: number) => time.runPromise(TestClock.adjust(`${seconds} seconds`))
    return { t, client, reads, later }
  }

  it("is refused past the limit of ListTasks, before anything is read", async () => {
    const { client, reads, t } = await limited({ listsPerMinute: 2 })
    await client.send(t.send())
    for (let i = 0; i < 2; i++) expect(await said(rpc(t, "ListTasks"))).toBe("ok")
    const before = reads.length
    expect(before).toBeGreaterThan(0)
    expect(await said(rpc(t, "ListTasks"))).toBe(BUSY)
    expect(await said(rpc(t, "ListTasks", { includeArtifacts: true }))).toBe(BUSY)
    expect(reads.slice(before)).toEqual([])
  })

  it("is refused past the limit of GetTask, whether or not there is such a task", async () => {
    const { client, reads, t } = await limited({ getsPerMinute: 2 })
    const { id } = await client.send(t.send())
    for (let i = 0; i < 2; i++) expect((await client.get(id)).state).toBe("working")
    const before = reads.length
    // As our own client is told it: a refusal that is only for now.
    expect(isBusy(await client.get(id).catch((e: unknown) => e))).toBe(true)
    for (const asked of [id, `a2a-other-job-${"0".repeat(32)}`, "run-1"]) {
      expect(await said(rpc(t, "GetTask", { id: asked }))).toBe(BUSY)
    }
    expect(reads.slice(before)).toEqual([])
  })

  it("counts ListTasks, GetTask, new messages and each client apart", async () => {
    const { client, t } = await limited({ listsPerMinute: 1, getsPerMinute: 1, ratePerMinute: 1 })
    const { id } = await client.send(t.send("m-1"))
    await expect(client.send(t.send("m-2"))).rejects.toThrow(BUSY)
    expect(await said(rpc(t, "ListTasks"))).toBe("ok")
    expect(await said(rpc(t, "ListTasks"))).toBe(BUSY)
    expect(await said(rpc(t, "GetTask", { id }))).toBe("ok")
    expect(await said(rpc(t, "GetTask", { id }))).toBe(BUSY)
    // Another client of the job, and the same client of another job, have their own.
    expect(await said(rpc(t, "ListTasks", {}, { token: "audit-token" }))).toBe("ok")
    expect(await said(rpc(t, "GetTask", { id }, { token: "audit-token" }))).toBe("no such task")
    expect(await said(rpc(t, "ListTasks", {}, { job: "stock-check" }))).toBe("ok")
  })

  // A console job that was deleted leaves its id free for another tenant, in a process that still counts its calls.
  it("counts each tenant's apart, also under a job id and a client name another had", async () => {
    const limits = { listsPerMinute: 1, getsPerMinute: 1 }
    const acme = await setup({ ...limits, ratePerMinute: 1 })
    const globex = await setup({ ...limits, ratePerMinute: 1, tenant: "globex" })
    await acme.admit("other-job")
    await globex.admit("other-job")
    const message = (messageId: string) => ({
      message: { messageId, role: "ROLE_USER", parts: [{ data: { sku: "A-1" } }] },
      metadata: { hops: 1 }
    })
    const buckets = new TokenBuckets()
    const served = [
      [createA2aRoutes({ ...limits, api: acme.app.runApi, secrets, buckets }), "ordering-token"],
      [createA2aRoutes({ ...limits, api: globex.app.runApi, secrets, buckets }), "globex-token"]
    ] as const
    for (const [routes, token] of served) {
      const t = { ...acme, hooks: routes }
      expect(await said(rpc(t, "SendMessage", message("m-1"), { token }))).toBe("ok")
      expect(await said(rpc(t, "SendMessage", message("m-2"), { token }))).toBe(BUSY)
      for (const [method, params] of [["ListTasks", {}], ["GetTask", { id: "run-1" }]] as const) {
        const first = method === "ListTasks" ? "ok" : "no such task"
        expect(await said(rpc(t, method, params, { token }))).toBe(first)
        expect(await said(rpc(t, method, params, { token }))).toBe(BUSY)
      }
    }
  })

  it("lets reads through again as time passes", async () => {
    const { client, later, t } = await limited({ listsPerMinute: 2, getsPerMinute: 2 })
    const { id } = await client.send(t.send())
    const reads = [() => said(rpc(t, "ListTasks")), () => said(rpc(t, "GetTask", { id }))]
    for (const read of reads) expect([await read(), await read(), await read()]).toEqual(["ok", "ok", BUSY])
    await later(29)
    for (const read of reads) expect(await read()).toBe(BUSY)
    await later(1)
    for (const read of reads) expect([await read(), await read()]).toEqual(["ok", BUSY])
  })

  it("never keeps a task from being cancelled, or a repeated message from its answer", async () => {
    const { client, t } = await limited({ listsPerMinute: 1, getsPerMinute: 1, ratePerMinute: 1 })
    const { id } = await client.send(t.send())
    await rpc(t, "ListTasks")
    await client.get(id)
    expect(await said(rpc(t, "ListTasks"))).toBe(BUSY)
    expect(await said(rpc(t, "GetTask", { id }))).toBe(BUSY)
    for (let i = 0; i < 2; i++) expect((await client.send(t.send())).id).toBe(id)
    for (let i = 0; i < 2; i++) await client.cancel(id)
    expect((await t.probe.signals(runId(id), "kill")).length).toBeGreaterThan(0)
    expect(await t.cardStatus("ordering-token", "other-job")).toBe(200)
  })

  it("tells a client the job does not name what it always did, however often it asks", async () => {
    const { t } = await limited({ listsPerMinute: 1, getsPerMinute: 1 })
    const theirs = { job: "stock-check", token: "audit-token" }
    for (let i = 0; i < 3; i++) {
      expect(await said(rpc(t, "ListTasks", {}, theirs))).toBe("no such task")
      expect(await said(rpc(t, "GetTask", { id: "run-1" }, theirs))).toBe("no such task")
    }
  })

  it("takes 60 lists and 600 reads of a task a minute unless told otherwise", async () => {
    const { t } = await limited({})
    const many = async (most: number, method: "GetTask" | "ListTasks", params: object) => {
      const answers: string[] = []
      for (let i = 0; i <= most; i++) answers.push(await said(rpc(t, method, params)))
      expect(answers.filter((a) => a !== BUSY)).toHaveLength(most)
      expect(answers.at(-1)).toBe(BUSY)
    }
    await many(60, "ListTasks", {})
    await many(600, "GetTask", { id: "run-1" })
  })
})

describe("a job made in the console", () => {
  const made = {
    id: "stock-made",
    name: "Stock",
    agentId: "stock",
    input: { question: "in stock?" },
    manual: false,
    a2a: { clients: ["ordering"], input: { sku: "string" }, ratePerMinute: 10, maxConcurrent: 2 }
  }

  it("names only the tenant's A2A clients, and is called once admitted", async () => {
    const t = await setup()
    const create = (over: object) => t.call("POST", "/api/definitions/jobs", "carol", { ...made, ...over })
    for (
      const a2a of [
        { ...made.a2a, clients: ["nobody"] },
        { ...made.a2a, clients: [] },
        { ...made.a2a, ratePerMinute: 0 },
        { ...made.a2a, input: { question: "string" } }
      ]
    ) expect((await create({ a2a })).status).toBe(400)
    expect((await create({})).status).toBe(200)
    const client = await t.client("ordering-token", "stock-made")
    await expect(client.send(t.send())).rejects.toThrow("admission")
    await t.admit("stock-made")
    expect((await client.send(t.send())).state).toBe("working")
    expect((await t.probe.started())[0]).toMatchObject({ jobId: "stock-made", requester: "a2a:ordering" })
  })
})

describe("what a review found", () => {
  it("keeps a task from whoever takes its job's id in another tenant", async () => {
    const t = await setup()
    await t.admit()
    const { id } = await (await t.client()).send(t.send())
    const run = (await Effect.runPromise(t.store.getRun(runId(id))))!
    // Same job id, client name and message id, another tenant: another task.
    const theirs = `a2a-stock-check-${createHash("sha256").update("globex\0ordering\0m-1").digest("hex").slice(0, 32)}`
    expect(id).not.toBe(theirs)
    expect(run.tenant).toBe("acme")
  })

  it("gives up a task whose workflow ended without a report, and frees its place", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    const first = await client.send(t.send("m-1"))
    const second = await client.send(t.send("m-2"))
    await t.probe.close(runId(first.id))
    await t.probe.close(runId(second.id))
    expect((await client.send(t.send("m-3"))).state).toBe("working")
    expect(await client.get(first.id)).toMatchObject({ state: "failed", status: "escalated" })
    await expect(client.cancel(second.id)).rejects.toThrow("has ended")
  })

  it("holds the limit of runs going for calls that arrive together", async () => {
    const t = await setup()
    await t.admit()
    const client = await t.client()
    const sent = await Promise.allSettled(["a", "b", "c", "d", "e"].map((id) => client.send(t.send(id))))
    expect(sent.filter((s) => s.status === "fulfilled")).toHaveLength(2)
    expect(await t.probe.started()).toHaveLength(2)
  })

  it("reads no more of a body than it takes, and records who cancelled", async () => {
    const t = await setup()
    await t.admit()
    const res = await t.hooks.request("/a2a/stock-check", {
      method: "POST",
      headers: { authorization: "Bearer ordering-token", "a2a-version": "1.0" },
      body: "x".repeat(70_000)
    })
    expect(res.status).toBe(413)
    const client = await t.client()
    const { id } = await client.send(t.send())
    await client.cancel(id)
    expect((await Effect.runPromise(t.store.listAudit(runId(id)))).map((a) => `${a.step} ${a.outcome}`))
      .toContain("kill requested by a2a:ordering")
  })
})

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** Is it still unanswered after a while? */
const waits = (answer: Promise<unknown>) => Promise.race([answer.then(() => false), pause(1_500).then(() => true)])

interface Answered {
  readonly result: {
    readonly task: {
      readonly id: string
      readonly status: { readonly state: string }
      readonly metadata: { readonly status: string }
      readonly artifacts?: Array<{ readonly parts: Array<{ readonly data?: unknown }> }>
    }
  }
}

/** A `SendMessage` as another platform's client sends it: it asks for nothing, so it waits. */
const message = (
  messageId: string,
  { metadata, returnImmediately, signal, token = "ordering-token" }: {
    token?: string
    metadata?: Record<string, unknown>
    returnImmediately?: boolean
    signal?: AbortSignal
  } = {}
): RequestInit => ({
  method: "POST",
  headers: { authorization: `Bearer ${token}`, "a2a-version": "1.0" },
  ...(signal ? { signal } : {}),
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "SendMessage",
    params: {
      message: { messageId, role: "ROLE_USER", parts: [{ data: { sku: "A-1" } }] },
      ...(metadata ? { metadata } : {}),
      ...(returnImmediately === undefined ? {} : { configuration: { returnImmediately } })
    }
  })
})

const sent = async (t: Setup, messageId: string, how?: Parameters<typeof message>[1]) =>
  ((await (await t.hooks.request("/a2a/stock-check", message(messageId, how))).json()) as Answered).result.task

/** The task a message of `ordering` names, once its run is there. */
const taskIdOf = async (t: Setup, messageId: string) => {
  const hash = createHash("sha256").update(`acme\0ordering\0${messageId}`).digest("hex").slice(0, 32)
  const id = `a2a-stock-check-${hash}`
  while (!(await Effect.runPromise(t.store.getRun(runId(id))))) await pause(50)
  return id
}

const done = { status: "succeeded", outcome: "succeeded" } as const
const WORKING = "TASK_STATE_WORKING"
const COMPLETED = "TASK_STATE_COMPLETED"
/** Far longer than a test may take: a call that is answered was not let go by the limit. */
const LONG = 120_000

describe("a SendMessage that waits", () => {
  const ready = async (options?: Parameters<typeof setup>[0]) => {
    const t = await setup({ waitMs: LONG, ...options })
    await t.admit()
    return t
  }

  it("answers once the run has ended, with the answer, in the one call", async () => {
    const t = await ready()
    const answer = sent(t, "m-1")
    const id = await taskIdOf(t, "m-1")
    expect(await waits(answer)).toBe(true)
    await Effect.runPromise(t.store.appendRunEvent({
      id: `${id}:1:1:0`,
      runId: runId(id),
      ts: "2026-12-17T10:00:00.000Z",
      attempt: 1,
      step: 0,
      kind: "model",
      calls: [],
      proposal: { type: "finish", output: { answer: "3 left" } },
      durationMs: 5
    }))
    await t.report(id, done)
    const task = await answer
    expect(task).toMatchObject({ id, status: { state: COMPLETED } })
    expect(task.artifacts?.[0]?.parts[0]?.data).toEqual({ answer: "3 left" })
    // A repeat of an ended one is answered at once.
    expect(await sent(t, "m-1")).toMatchObject({ id, status: { state: COMPLETED } })
    expect(await t.probe.started()).toHaveLength(1)
  })

  it.each([
    ["failed", "rejected", "TASK_STATE_REJECTED"],
    ["failed", "escalated", "TASK_STATE_FAILED"],
    ["cancelled", "cancelled", "TASK_STATE_CANCELED"]
  ])("ends the wait with a run that ended %s/%s", async (status, outcome, state) => {
    const t = await ready()
    const answer = sent(t, "m-1")
    await t.report(await taskIdOf(t, "m-1"), { status: status as Run["status"], outcome })
    expect(await answer).toMatchObject({ status: { state }, metadata: { status: outcome } })
  })

  it.each([
    ["asks for it", { returnImmediately: true }],
    ["says how far along it is", { metadata: { hops: 1 } }]
  ])("is answered at once when the caller %s", async (_, how) => {
    const t = await ready()
    expect(await sent(t, "m-1", how)).toMatchObject({ status: { state: WORKING } })
  })

  it("gives the task as it stands when its time is up", async () => {
    const t = await ready({ waitMs: 5_000 })
    const asked = Date.now()
    const answer = sent(t, "m-1")
    await t.report(await taskIdOf(t, "m-1"), { status: "waiting_approval" })
    expect(await answer).toMatchObject({ status: { state: WORKING }, metadata: { status: "waiting_approval" } })
    expect(Date.now() - asked).toBeGreaterThanOrEqual(4_900)
  })

  it("holds no turn of the job: others call, read and cancel meanwhile", async () => {
    const t = await ready()
    const answer = sent(t, "m-1")
    const id = await taskIdOf(t, "m-1")
    expect(await waits(answer)).toBe(true)
    expect(await sent(t, "m-2", { returnImmediately: true })).toMatchObject({ status: { state: WORKING } })
    const client = await t.client()
    expect((await client.get(id)).state).toBe("working")
    await client.cancel(id)
    await t.report(id, { status: "cancelled", outcome: "cancelled" })
    expect(await answer).toMatchObject({ status: { state: "TASK_STATE_CANCELED" } })
  })

  it("waits for a repeat of a task that is still working", async () => {
    const t = await ready()
    const { id } = await sent(t, "m-1", { returnImmediately: true })
    const answer = sent(t, "m-1")
    expect(await waits(answer)).toBe(true)
    await t.report(id, done)
    expect(await answer).toMatchObject({ id, status: { state: COMPLETED } })
    expect(await t.probe.started()).toHaveLength(1)
  })

  it("lets only so many wait at once, and gives a place back", async () => {
    const t = await ready({ maxWaiting: 1 })
    const calls = ["m-1", "m-2"].map((messageId) => ({ messageId, answer: sent(t, messageId) }))
    // One of the two has the place; the other is answered at once.
    const over = await Promise.race(calls.map(async (c) => ({ ...c, task: await c.answer })))
    expect(over.task).toMatchObject({ status: { state: WORKING } })
    const held = calls.find((c) => c.messageId !== over.messageId)!
    expect(await waits(held.answer)).toBe(true)
    await t.report(await taskIdOf(t, held.messageId), done)
    expect(await held.answer).toMatchObject({ status: { state: COMPLETED } })
    const next = sent(t, over.messageId)
    expect(await waits(next)).toBe(true)
    await t.report(over.task.id, done)
    expect(await next).toMatchObject({ status: { state: COMPLETED } })
  })

  it("stops waiting for a caller that has gone, and gives its place back", async () => {
    const t = await ready({ maxWaiting: 1 })
    // A real server, which is what notices that a connection closed.
    let listening: (port: number) => void
    const port = new Promise<number>((resolve) => (listening = resolve))
    const server = serve({ fetch: t.hooks.fetch, port: 0, hostname: "127.0.0.1" }, (at) => listening(at.port))
    try {
      const gone = new AbortController()
      const first = fetch(`http://127.0.0.1:${await port}/a2a/stock-check`, message("m-1", { signal: gone.signal }))
        .then(() => "answered", () => "gone")
      const id = await taskIdOf(t, "m-1")
      expect(await waits(first)).toBe(true)
      gone.abort()
      expect(await first).toBe("gone")
      // The server hears of it in a moment; then a call that waits has the one place again.
      let next = sent(t, "m-1")
      while (!(await waits(next))) next = sent(t, "m-1")
      await t.report(id, done)
      expect(await next).toMatchObject({ status: { state: COMPLETED } })
    } finally {
      server.close()
    }
  })

  it("answers those that wait when the instance is told to stop, and makes no more wait", async () => {
    const t = await ready()
    const calls = [sent(t, "m-1"), sent(t, "m-2")]
    await Promise.all(["m-1", "m-2"].map((m) => taskIdOf(t, m)))
    expect(await waits(Promise.race(calls))).toBe(true)
    t.app.drain()
    for (const task of await Promise.all(calls)) expect(task).toMatchObject({ status: { state: WORKING } })
    expect(await sent(t, "m-1")).toMatchObject({ status: { state: WORKING } })
  })

  it("gives the caller its task when the run cannot be read while it waits", async () => {
    let down = false
    const t = await ready({
      wrap: (s) => ({ ...s, getRun: (id) => down ? Effect.die(new Error("the store is down")) : s.getRun(id) })
    })
    const answer = sent(t, "m-1")
    const id = await taskIdOf(t, "m-1")
    expect(await waits(answer)).toBe(true)
    down = true
    expect(await answer).toMatchObject({ id, status: { state: WORKING } })
  })
})

/** The promise, or a failure that says so when it is not settled in time. */
const within = <A>(ms: number, promise: Promise<A>) =>
  Promise.race([promise, pause(ms).then(() => Promise.reject(new Error(`no answer in ${ms} ms`)))])

/** Puts an answer on the run's record, as the worker would. */
const answerWith = (t: Setup, id: string) =>
  Effect.runPromise(t.store.appendRunEvent({
    id: `${id}:1:1:0`,
    runId: runId(id),
    ts: "2026-12-17T10:00:00.000Z",
    attempt: 1,
    step: 0,
    kind: "model",
    calls: [],
    proposal: { type: "finish", output: { answer: "3 left" } },
    durationMs: 5
  }))

describe("the time a SendMessage waits", () => {
  const ready = async (options?: Parameters<typeof setup>[0]) => {
    const t = await setup({ waitMs: LONG, ...options })
    await t.admit()
    return t
  }

  it.each([
    ["its time is up", { waitMs: 4_000 }, false],
    ["the API is told to stop", {}, true]
  ])("ends the wait without asking Temporal when %s", async (_, options, stop) => {
    const t = await ready(options)
    const answer = sent(t, "m-1")
    await taskIdOf(t, "m-1")
    expect(await waits(answer)).toBe(true)
    // Asked from here on, when the call is waiting: counted, as an answer that never comes is cut by a limit all the same.
    let asked = 0
    t.controller.isOpen = () =>
      Effect.suspend(() => {
        asked++
        return Effect.never
      })
    if (stop) t.app.health.drain()
    expect(await within(8_000, answer)).toMatchObject({ status: { state: WORKING } })
    expect(asked).toBe(0)
  })

  it.each([["getRun"], ["listA2aTasks"]] as const)(
    "ends on time with the task as last read when %s never answers",
    async (read) => {
      let down = false
      const t = await ready({
        waitMs: 5_000,
        wrap: (s) => ({ ...s, [read]: (arg: never) => down ? Effect.never : s[read](arg) })
      })
      const answer = sent(t, "m-1")
      const id = await taskIdOf(t, "m-1")
      await t.report(id, { status: "waiting_approval" })
      expect(await waits(answer)).toBe(true)
      down = true
      const task = await within(12_000, answer)
      expect(task).toMatchObject({ id, status: { state: WORKING } })
      // What was read before the store stopped answering is told.
      if (read === "listA2aTasks") expect(task.metadata.status).toBe("waiting_approval")
    }
  )

  it("is counted from when the call arrived, not from when the wait begins", async () => {
    let slow = false
    let signedIn = 0
    const t = await ready({
      waitMs: 6_000,
      // Saying who calls, the first thing done with a call, takes as long as the call may wait.
      keys: {
        ...secrets,
        get: (name) => {
          if (!slow || name !== "a2a-ordering") return secrets.get(name)
          slow = false
          return Effect.delay(secrets.get(name), 6_000).pipe(
            Effect.tap(() => Effect.sync(() => void (signedIn = Date.now())))
          )
        }
      }
    })
    slow = true
    expect(await sent(t, "m-1")).toMatchObject({ status: { state: WORKING } })
    expect(Date.now() - signedIn).toBeLessThan(3_000)
  })
})

describe("a waiting call of a client that loses its access", () => {
  const made = {
    id: "stock-made",
    name: "Stock",
    agentId: "stock",
    input: { question: "in stock?" },
    manual: false,
    a2a: { clients: ["ordering"], input: { sku: "string" }, ratePerMinute: 10, maxConcurrent: 2 }
  }
  const noSuchTask = { error: { code: -32001 } }

  it("is told there is no such task once the client is taken off the job", async () => {
    const t = await setup({ waitMs: LONG })
    expect((await t.call("POST", "/api/definitions/jobs", "carol", made)).status).toBe(200)
    await t.admit("stock-made")
    const answer = Promise.resolve(t.hooks.request("/a2a/stock-made", message("m-1"))).then((r) => r.json())
    expect(await waits(answer)).toBe(true)
    const [run] = await t.probe.started()
    const replaced = { ...made, a2a: { ...made.a2a, clients: ["audit"] } }
    expect((await t.call("PUT", "/api/definitions/jobs/stock-made", "carol", replaced)).status).toBe(200)
    await answerWith(t, run!.runId)
    await t.report(run!.runId, done)
    const said = await answer
    expect(said).toMatchObject(noSuchTask)
    expect(JSON.stringify(said)).not.toContain("3 left")
  })

  /** A call waiting with the secrets answering, which then turn into `broken` for the client's token. */
  const losing = async (broken: Effect.Effect<never[]>) => {
    let lost = false
    const t = await setup({
      waitMs: LONG,
      keys: { ...secrets, get: (name) => lost && name === "a2a-ordering" ? broken : secrets.get(name) }
    })
    await t.admit()
    const answer = Promise.resolve(t.hooks.request("/a2a/stock-check", message("m-1"))).then((r) => r.json())
    const id = await taskIdOf(t, "m-1")
    expect(await waits(answer)).toBe(true)
    lost = true
    await answerWith(t, id)
    await t.report(id, done)
    const said = await within(10_000, answer)
    expect(JSON.stringify(said)).not.toContain("3 left")
    return { id, said }
  }

  it("is told there is no such task once its token is withdrawn", async () => {
    expect((await losing(Effect.succeed([]))).said).toMatchObject(noSuchTask)
  })

  it.each([["fail", Effect.die(new Error("the secrets are down"))], ["never answer", Effect.never]])(
    "is given the task as it knew it, never the answer, when the secrets %s",
    async (_, broken) => {
      const { id, said } = await losing(broken)
      expect(said).toMatchObject({ result: { task: { id, status: { state: WORKING } } } })
    }
  )
})

describe("the places of the calls that wait", () => {
  it("are shared out, so that one client cannot take them all", async () => {
    const t = await setup({ waitMs: LONG, waitingPerClient: 1 })
    await t.admit("other-job")
    const call = async (messageId: string, token?: string) =>
      ((await (await t.hooks.request("/a2a/other-job", message(messageId, token ? { token } : {}))).json()) as Answered)
        .result.task
    const first = call("m-1")
    expect(await waits(first)).toBe(true)
    // The client's share is taken: one more of its calls is answered at once.
    expect(await within(5_000, call("m-1"))).toMatchObject({ status: { state: WORKING } })
    const audits = call("m-2", "audit-token")
    expect(await waits(audits)).toBe(true)
    for (const { runId: id } of await t.probe.started()) await t.report(id, done)
    expect(await first).toMatchObject({ status: { state: COMPLETED } })
    expect(await audits).toMatchObject({ status: { state: COMPLETED } })
  })
})

describe("the card", () => {
  const card = (t: Setup, headers: Record<string, string> = {}, token = "ordering-token", origin = "") =>
    t.hooks.request(`${origin}/a2a/stock-check/.well-known/agent-card.json`, {
      headers: { authorization: `Bearer ${token}`, ...headers }
    })
  const caching = (res: Response) => ["cache-control", "vary", "etag"].map((h) => res.headers.get(h))

  it("may be kept by its caller for a minute, and is not sent again to one that has it", async () => {
    const t = await setup()
    const res = await card(t)
    const etag = res.headers.get("etag")!
    expect(res.headers.get("content-type")).toBe("application/json")
    expect(caching(res)).toEqual(["private, max-age=60", "Authorization", etag])
    expect(etag).toBe(`"${createHash("sha256").update(await res.text()).digest("hex")}"`)
    for (const held of [etag, `W/${etag}`, `"another", ${etag}`, `"a,b" , W/${etag}`, "*"]) {
      const same = await card(t, { "if-none-match": held })
      expect([held, same.status, await same.text()]).toEqual([held, 304, ""])
      expect(caching(same)).toEqual(["private, max-age=60", "Authorization", etag])
    }
    for (const held of [`"another"`, etag.slice(1, -1), ""]) {
      expect((await card(t, { "if-none-match": held })).status).toBe(200)
    }
    // Another address in it is another card.
    const elsewhere = await card(t, { "if-none-match": etag }, "ordering-token", "http://elsewhere.test")
    expect(elsewhere.status).toBe(200)
    expect(elsewhere.headers.get("etag")).not.toBe(etag)
  })

  it("is refused as before to whoever may not read it, whatever they say they have", async () => {
    const t = await setup()
    const etag = (await card(t)).headers.get("etag")!
    for (const [token, status] of [["wrong", 401], ["audit-token", 403]] as const) {
      for (const held of [etag, "*"]) {
        const res = await card(t, { "if-none-match": held }, token)
        expect(res.status).toBe(status)
        expect([res.headers.get("etag"), res.headers.get("cache-control")]).toEqual([null, null])
      }
    }
  })
})
