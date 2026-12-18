import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import type { AgentTest, RunEvent } from "@agent-platform/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { runId } from "../src/domain/ids"
import type { AgentTestsView, JobView, Run, RunDetail } from "../src/domain/types"
import { keepable, matches, testOutcome } from "../src/service/agent-tests"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// Tests kept from runs: what a run becomes when kept, how a test run is read, and who may do what through the API.

const at = "2026-12-14T10:00:00.000Z"
const base = (id: string, step?: number) => ({
  id,
  runId: "r",
  ts: at,
  attempt: 1,
  ...(step === undefined ? {} : { step })
})
const finish = (answer: Record<string, unknown>, id = "m9"): RunEvent => ({
  ...base(id, 9),
  kind: "model",
  calls: [],
  proposal: { type: "finish", output: answer },
  durationMs: 1
})
const call = (id: string, step: number, args: Record<string, unknown>, approved = false): RunEvent => ({
  ...base(id, step),
  kind: "tool_call",
  tool: "stock.listItems",
  args,
  sideEffect: "read",
  approved,
  idempotencyKey: `r:${step}:stock.listItems`
})
const events: RunEvent[] = [
  { ...base("in"), kind: "input", agentId: "stock-helper", requester: "dave", input: { message: "What is out?" } },
  { ...base("q", 0), kind: "message", from: "agent", text: "Which shelf?" },
  { ...base("a", 0), kind: "message", from: "user", text: "Shelf B", by: "dave" },
  call("c1", 1, { shelf: "B" }),
  {
    ...base("f1", 1),
    kind: "tool_result",
    tool: "stock.listItems",
    ok: false,
    problem: "the tool call failed",
    durationMs: 3
  },
  { ...call("c1b", 1, { shelf: "B" }), attempt: 2 },
  {
    ...base("r1", 1),
    kind: "tool_result",
    tool: "stock.listItems",
    ok: true,
    result: { items: ["I-1"] },
    durationMs: 3
  },
  call("c2", 2, { shelf: "C" }, true),
  { ...base("r2", 2), kind: "tool_result", tool: "stock.listItems", ok: true, result: { items: [] }, durationMs: 3 },
  finish({ answer: "I-1, I-2", count: 2 })
]
const run = (over: Partial<Run> = {}): Run => ({
  id: runId("r"),
  tenant: "acme" as Run["tenant"],
  agentId: "stock-helper",
  requester: "dave",
  status: "succeeded",
  outcome: "succeeded",
  startedAt: at,
  summary: {},
  ...over
})

describe("keeping a run as a test", () => {
  it("keeps the input, each step's call as it finally went, what the person said and how approvals went", () => {
    const kept = keepable(run(), events, [])
    expect(kept).toEqual({
      ok: true,
      input: { message: "What is out?" },
      recording: {
        calls: [
          { tool: "stock.listItems", args: { shelf: "B" }, ok: true, result: { items: ["I-1"] } },
          { tool: "stock.listItems", args: { shelf: "C" }, ok: true, result: { items: [] } }
        ],
        replies: ["Shelf B"],
        approvals: [{ tool: "stock.listItems", args: { shelf: "C" }, approved: true }]
      },
      ends: { of: "answer" },
      end: { answer: "I-1, I-2", count: 2 }
    })
  })

  it("ends at the write a trial stopped at", () => {
    const held: RunEvent = { ...base("w", 3), kind: "would_write", tool: "stock.order", args: { item: "I-1" } }
    expect(keepable(run({ outcome: "would_write" }), [...events.slice(0, 9), held], [])).toMatchObject({
      ok: true,
      ends: { of: "write", tool: "stock.order" },
      end: { item: "I-1" }
    })
  })

  it("refuses a run still going, one that ended otherwise, and one whose content was cut", () => {
    expect(keepable(run({ status: "running", outcome: undefined }), events, [])).toMatchObject({ ok: false })
    expect(keepable(run({ status: "failed", outcome: "denied" }), events, [])).toMatchObject({ ok: false })
    const cut: RunEvent = {
      ...base("big", 2),
      kind: "tool_result",
      tool: "stock.listItems",
      ok: true,
      result: { truncated: "…" },
      durationMs: 1
    }
    expect(keepable(run(), [...events.slice(0, 8), cut, events[9]!], [])).toEqual({
      ok: false,
      reason: "what stock.listItems was given or answered was too large to record whole"
    })
  })
})

const test: AgentTest = {
  id: "out-of-stock",
  agentId: "stock-helper",
  name: "Out of stock",
  fromRun: "r",
  input: { message: "What is out?" },
  recording: { calls: [], replies: [], approvals: [] },
  ends: { of: "answer" },
  expect: { answer: { match: "same_items", value: "I-2, I-1" }, count: { match: "equals", value: 2 } }
}

describe("how a test run went", () => {
  it("matches as asked: equal, the same items in any order, or containing", () => {
    expect([matches("equals", 2, "2"), matches("equals", "2 items", 2)]).toEqual([true, false])
    expect([matches("same_items", "b, a", "a,b"), matches("same_items", "a", "a, b")]).toEqual([true, false])
    expect([matches("contains", "I-1 is OUT", "out"), matches("contains", "none", "I-1")]).toEqual([true, false])
  })

  it("passes when the answer holds, and says what did not", () => {
    expect(testOutcome(test, run({ status: "running", outcome: undefined }), [])).toEqual({ result: "running" })
    expect(testOutcome(test, run(), events)).toEqual({ result: "pass" })
    expect(testOutcome(test, run(), [finish({ answer: "I-1" })])).toEqual({
      result: "fail",
      problems: ["answer: expected the items I-2, I-1, got \"I-1\"", "count: expected 2, got nothing"]
    })
    expect(testOutcome(test, run({ status: "failed", outcome: "step_limit" }), [])).toEqual({
      result: "fail",
      problems: ["the run ended step_limit"]
    })
  })

  it("names what the recording did not have", () => {
    const lacking: RunEvent = {
      ...base("n", 2),
      kind: "not_recorded",
      what: "call",
      tool: "stock.getItem",
      args: { id: "I-1" }
    }
    expect(testOutcome(test, run({ status: "failed", outcome: "unrecorded" }), [lacking])).toEqual({
      result: "fail",
      problems: ["it called stock.getItem with {\"id\":\"I-1\"}, which the recording does not have"]
    })
  })

  it("checks the write a trial stopped at, when that is the end", () => {
    const write: AgentTest = {
      ...test,
      ends: { of: "write", tool: "stock.order" },
      expect: { item: { match: "equals", value: "I-1" } }
    }
    const held = (tool: string, item: string): RunEvent => ({
      ...base("w", 3),
      kind: "would_write",
      tool,
      args: { item }
    })
    const stopped = run({ outcome: "would_write" })
    expect(testOutcome(write, stopped, [held("stock.order", "I-1")])).toEqual({ result: "pass" })
    expect(testOutcome(write, stopped, [held("stock.cancel", "I-1")])).toMatchObject({ result: "fail" })
    expect(testOutcome(write, stopped, [held("stock.order", "I-2")])).toMatchObject({ result: "fail" })
    expect(testOutcome(test, stopped, [held("stock.order", "I-1")])).toEqual({
      result: "fail",
      problems: ["it would call stock.order instead of answering"]
    })
  })
})

// ---- Through the API ----

const spec = {
  id: "stock-helper",
  name: "Stock helper",
  description: "Says what is out of stock",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

const setup = async () => {
  const { store } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const app = createApp({ store, auth: devAuth, devAuth, controller, ingestToken: "ingest" })
  const api = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const internal = (path: string, body: unknown) =>
    app.request(`/internal/${path}`, {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify(body)
    })
  const ok = async (r: Response) => {
    expect(r.status, await r.clone().text()).toBe(200)
    return r.json() as Promise<any>
  }
  await ok(
    await api("POST", "/api/integrations", "carol", {
      id: "stock",
      baseUrl: "https://stock.example",
      document: {
        openapi: "3.0.0",
        info: { title: "Stock" },
        paths: { "/items": { get: { operationId: "listItems" } } }
      },
      operations: [{ id: "listItems", description: "Items", classification: "internal" }]
    })
  )
  const register = async (over: Record<string, unknown> = {}) => {
    const decoded = await Effect.runPromise(decodeSpec({ ...spec, ...over }))
    await ok(
      await internal("agents", {
        tenant: "acme",
        id: decoded.id,
        name: decoded.name,
        description: decoded.description,
        riskTier: decoded.riskTier,
        specHash: specHash(decoded),
        source: "console",
        tools: [{
          name: "stock.listItems",
          description: "Items",
          sideEffect: "read",
          classification: "internal",
          capability: "stock.read"
        }],
        limits: decoded.limits
      })
    )
    return specHash(decoded)
  }
  /** A finished run, as the worker reports it. */
  const report = async (id: string, outcome: string, answer?: Record<string, unknown>, extra: RunEvent[] = []) => {
    const mine = (e: RunEvent): RunEvent => ({ ...e, id: `${id}:${e.id}`, runId: id })
    for (const e of [...events.slice(0, 9), ...(answer ? [finish(answer)] : []), ...extra]) {
      await ok(await internal("events", mine(e)))
    }
    await ok(
      await internal("runs", {
        id,
        tenant: "acme",
        agentId: "stock-helper",
        requester: "dave",
        status: outcome === "succeeded" ? "succeeded" : "failed",
        outcome,
        startedAt: at,
        summary: {}
      })
    )
  }
  return { app, store, controller, probe, api, ok, register, report }
}

describe("tests through the API", () => {
  it("are kept from a run by the tenant admin only, from a run that answered, with fields its answer has", async () => {
    const t = await setup()
    await t.ok(await t.api("POST", "/api/definitions/agents", "carol", spec))
    await t.report("run-good", "succeeded", { answer: "I-1, I-2" })
    await t.report("run-bad", "step_limit")
    const body = {
      id: "out-of-stock",
      name: "Out of stock",
      expect: { answer: { match: "same_items", value: "I-2, I-1" } }
    }

    expect((await t.ok(await t.api("GET", "/api/runs/run-good", "carol")) as RunDetail).canKeepTest).toBe(true)
    expect((await t.ok(await t.api("GET", "/api/runs/run-good", "bob")) as RunDetail).canKeepTest).toBeUndefined()
    for (const who of ["alice", "bob"]) {
      expect((await t.api("POST", "/api/runs/run-good/tests", who, body)).status).toBe(403)
    }
    expect((await t.api("POST", "/api/runs/run-good/tests", "mia", body)).status).toBe(403) // may not read runs
    expect((await t.api("POST", "/api/runs/run-bad/tests", "carol", body)).status).toBe(409)
    const missing = { ...body, expect: { total: { match: "equals", value: 2 } } }
    expect((await t.api("POST", "/api/runs/run-good/tests", "carol", missing)).status).toBe(400)
    expect((await t.api("POST", "/api/runs/run-good/tests", "carol", { ...body, id: "Not ok" })).status).toBe(400)

    const kept = await t.ok(await t.api("POST", "/api/runs/run-good/tests", "carol", body))
    expect(kept).toEqual({ id: "out-of-stock", version: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) })
    // It holds the run's content, so it is read as runs are.
    const version = await t.ok(await t.api("GET", `/api/definitions/versions/test/${kept.version}`, "alice"))
    expect(version.content.recording.replies).toEqual(["Shelf B"])
    expect((await t.api("GET", `/api/definitions/versions/test/${kept.version}`, "mia")).status).toBe(403)
    const listed = await t.ok(await t.api("GET", "/api/agents/stock-helper/tests", "carol")) as AgentTestsView
    expect(listed).toMatchObject({ canWrite: true, canRun: true })
    expect(listed.tests).toMatchObject([{ id: "out-of-stock", fromRun: "run-good", calls: 2, replies: 1 }])
    expect((await t.api("GET", "/api/agents/stock-helper/tests", "mia")).status).toBe(403)
    expect((await Effect.runPromise(t.store.listAudit(runId("run-good")))).at(-1)).toMatchObject({
      runId: "run-good",
      step: "test.kept"
    })
  })

  it("run as trials answered from their recordings, against the version served, and say how they went", async () => {
    const t = await setup()
    await t.ok(await t.api("POST", "/api/definitions/agents", "carol", spec))
    await t.report("run-good", "succeeded", { answer: "I-1, I-2" })
    const body = {
      id: "out-of-stock",
      name: "Out of stock",
      expect: { answer: { match: "same_items", value: "I-2, I-1" } }
    }
    const { version } = await t.ok(await t.api("POST", "/api/runs/run-good/tests", "carol", body))

    const runAll = (who: string, b: unknown = { times: 3 }) =>
      t.api("POST", "/api/agents/stock-helper/tests/run", who, b)
    expect((await runAll("mia")).status).toBe(409) // no worker serves it yet
    const served = await t.register()
    expect((await runAll("bob")).status).toBe(403)
    expect((await runAll("mia", { tests: ["nope"] })).status).toBe(404)
    expect((await runAll("mia", { times: 9 })).status).toBe(400)
    const { runIds } = await t.ok(await runAll("mia"))
    expect(runIds).toHaveLength(3)
    expect((await t.probe.started()).at(-1)).toMatchObject({
      agentId: "stock-helper",
      requester: "mia",
      input: { message: "What is out?" },
      trial: { agent: served },
      replay: { test: version, recording: { replies: ["Shelf B"] } }
    })

    // One answers right, one wrong, one needed a call the recording does not have.
    const lacking: RunEvent = {
      ...base("n", 2),
      kind: "not_recorded",
      what: "call",
      tool: "stock.listItems",
      args: { shelf: "D" }
    }
    await t.report(runIds[0], "succeeded", { answer: "I-2, I-1" })
    await t.report(runIds[1], "succeeded", { answer: "I-1" })
    await t.report(runIds[2], "unrecorded", undefined, [lacking])
    const [listed] = (await t.ok(await t.api("GET", "/api/agents/stock-helper/tests", "carol")) as AgentTestsView).tests
    expect(listed!.results).toMatchObject({ passed: 1, failed: 2, running: 0 })
    expect(listed!.results.latest.flatMap((l) => l.problems ?? [])).toEqual(expect.arrayContaining([
      "answer: expected the items I-2, I-1, got \"I-1\"",
      "it called stock.listItems with {\"shelf\":\"D\"}, which the recording does not have"
    ]))

    // A manager sees how they went against the agent in a job's release, not what they hold.
    await t.ok(
      await t.api("POST", "/api/definitions/jobs", "carol", {
        id: "stock-daily",
        name: "Daily stock",
        agentId: "stock-helper",
        input: { message: "What is out?" },
        manual: true
      })
    )
    const job = (await t.ok(await t.api("GET", "/api/jobs", "mia")) as JobView[]).find((j) => j.id === "stock-daily")
    expect(job!.keptTests).toEqual({
      canRun: true,
      tests: [{ id: "out-of-stock", name: "Out of stock", passed: 1, failed: 2, running: 0 }]
    })

    // A new version of the agent starts with no results.
    await t.ok(
      await t.api("PUT", "/api/definitions/agents/stock-helper", "carol", { ...spec, instructions: "Be brief." })
    )
    await t.register({ instructions: "Be brief." })
    const after = (await t.ok(await t.api("GET", "/api/agents/stock-helper/tests", "carol")) as AgentTestsView).tests[0]
    expect(after!.results).toMatchObject({ passed: 0, failed: 0, running: 0 })
  })

  it("are removed by the tenant admin, and their versions stay", async () => {
    const t = await setup()
    await t.report("run-good", "succeeded", { answer: "I-1" })
    await t.register()
    const body = { id: "out-of-stock", name: "Out", expect: { answer: { match: "contains", value: "I-1" } } }
    const { version } = await t.ok(await t.api("POST", "/api/runs/run-good/tests", "carol", body))
    expect((await t.api("DELETE", "/api/agents/stock-helper/tests/out-of-stock", "bob")).status).toBe(403)
    await t.ok(await t.api("DELETE", "/api/agents/stock-helper/tests/out-of-stock", "carol"))
    expect((await t.api("DELETE", "/api/agents/stock-helper/tests/out-of-stock", "carol")).status).toBe(404)
    expect((await t.ok(await t.api("GET", "/api/agents/stock-helper/tests", "carol")) as AgentTestsView).tests).toEqual(
      []
    )
    expect((await t.api("GET", `/api/definitions/versions/test/${version}`, "carol")).status).toBe(200)
  })

  it("go with their agent, so an agent made again under its id starts with none", async () => {
    const t = await setup()
    await t.ok(await t.api("POST", "/api/definitions/agents", "carol", spec))
    await t.report("run-good", "succeeded", { answer: "I-1" })
    const body = { id: "out-of-stock", name: "Out", expect: { answer: { match: "contains", value: "I-1" } } }
    await t.ok(await t.api("POST", "/api/runs/run-good/tests", "carol", body))
    await t.ok(await t.api("DELETE", "/api/definitions/agents/stock-helper", "carol"))
    await t.ok(await t.api("POST", "/api/definitions/agents", "carol", spec))
    const listed = await t.ok(await t.api("GET", "/api/agents/stock-helper/tests", "carol")) as AgentTestsView
    expect(listed.tests).toEqual([])
  })
})
