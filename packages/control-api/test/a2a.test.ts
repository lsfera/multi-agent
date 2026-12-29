import { a2aClient } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import { Effect } from "effect"
import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createApp, createHookApp, decodeJob, demoUsers, DevAuthenticator, type Scopes } from "../src"
import { runId } from "../src/domain/ids"
import type { JobView, Run } from "../src/domain/types"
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

const setup = async () => {
  const { store } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const jobs = await Promise.all([job, other].map((j) => Effect.runPromise(decodeJob(j))))
  const app = createApp({ store, auth: devAuth, devAuth, controller, jobs, scopes, ingestToken: "ingest" })
  const hooks = createHookApp({
    jobs,
    store: app.store,
    controller,
    secrets,
    scopes,
    run: app.run,
    a2a: { api: app.runApi }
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
      tenant: "acme",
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
    const jobs = await (await call("GET", "/api/jobs", "mia")).json() as JobView[]
    const { release } = jobs.find((j) => j.id === id)!
    const res = await call("POST", `/api/jobs/${id}/admit`, "mia", { release, view: [], edit: [], run: [] })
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
  return { store, controller, probe, call, admit, client, cardStatus, send, report, hooks }
}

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
