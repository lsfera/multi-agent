import type { RunDetail, RunEvent } from "@agent-platform/contracts"
import { ApprovalIdSchema, RunIdSchema, TenantIdSchema } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import {
  duration,
  entriesOf,
  expectationsOf,
  keptEndOf,
  linked,
  outputOf,
  proposeExpectations,
  spansOf,
  suggestedTestId,
  ticks,
  totals,
  transcriptOf
} from "./model"

const t = (second: number) => new Date(Date.UTC(2027, 0, 1, 0, 0, second)).toISOString()
const at = (second: number) => Date.parse(t(second))
const base = (id: string, second: number, step?: number) => ({
  id,
  runId: "r",
  ts: t(second),
  attempt: 1,
  ...(step === undefined ? {} : { step })
})
const model = (id: string, second: number, step: number, proposal: Record<string, unknown>): RunEvent => ({
  ...base(id, second, step),
  kind: "model",
  durationMs: 1000,
  proposal,
  calls: [{
    model: "m",
    system: "s",
    user: "u",
    tools: [],
    response: { text: "", stop: "tool_call", usage: { inputTokens: 10, outputTokens: 2 } },
    ranIn: "worker",
    durationMs: 900
  }]
})

const events: RunEvent[] = [
  { ...base("input", 0), kind: "input", agentId: "a", requester: "dave", input: { message: "Find one" } },
  model("asked", 2, 0, { type: "ask", message: "Which?" }),
  { ...base("q", 2, 0), kind: "message", from: "agent", text: "Which?" },
  { ...base("a", 12, 0), kind: "message", from: "user", text: "That one", by: "dave" },
  model("chose", 14, 1, { type: "tool", tool: "shop.buy", args: {} }),
  { ...base("policy", 14, 1), kind: "policy", tool: "shop.buy", args: {}, decision: "require_approval" },
  {
    ...base("approval", 15, 1),
    kind: "approval",
    approvalId: "appr-r-1",
    tool: "shop.buy",
    args: { amount: 5 },
    amount: 5
  },
  {
    ...base("call", 20, 1),
    kind: "tool_call",
    tool: "shop.buy",
    args: { amount: 5 },
    sideEffect: "write",
    approved: true,
    idempotencyKey: "r:1:shop.buy"
  },
  { ...base("result", 21, 1), kind: "tool_result", tool: "shop.buy", ok: true, result: { id: 7 }, durationMs: 1000 },
  model("done", 23, 2, { type: "finish", output: { answer: "Bought" } })
]

// How a peer's task ended is what this side knows of it: it may have answered nothing at all.
describe("a peer's task in the run", () => {
  it("is not said to have been answered", () => {
    const peer: RunEvent = {
      ...base("peer", 3, 0),
      kind: "peer",
      peer: "billing",
      call: "r.0.0",
      taskId: "t",
      status: "escalated"
    }
    expect(entriesOf(detail({}, [peer]))[0]).toMatchObject({ title: "Asked billing: escalated", failed: true })
  })
})

const detail = (over: Partial<RunDetail["run"]> = {}, kept = events): RunDetail => ({
  run: {
    id: RunIdSchema.make("r"),
    tenant: TenantIdSchema.make("acme"),
    agentId: "a",
    requester: "dave",
    status: "succeeded",
    outcome: "succeeded",
    startedAt: t(0),
    summary: {},
    ...over
  },
  audit: [{ runId: "r", ts: t(14), step: "policy:shop.buy", outcome: "require_approval" }],
  events: kept,
  approvals: [{
    id: ApprovalIdSchema.make("appr-r-1"),
    runId: RunIdSchema.make("r"),
    tenant: TenantIdSchema.make("acme"),
    requester: "dave",
    amount: 5,
    status: "approved",
    decidedBy: "alice",
    decidedAt: t(19)
  }],
  canKill: false,
  trace: { id: "abc" }
})

describe("timeline", () => {
  it("lays each thing out for as long as it took", () => {
    const spans = spansOf(detail(), at(999))
    expect(spans.map((s) => [s.kind, s.label, (s.start - at(0)) / 1000, (s.end - at(0)) / 1000])).toEqual([
      ["mark", "Started", 0, 0],
      ["model", "Model asked the person", 1, 2],
      ["waiting", "Waiting for the person", 2, 12],
      ["model", "Model chose shop.buy", 13, 14],
      ["mark", "Policy: needs approval", 14, 14],
      ["waiting", "Approval of shop.buy", 15, 19],
      ["tool", "shop.buy", 20, 21],
      ["model", "Model finished", 22, 23]
    ])
    // Opening the tool's row shows what it answered.
    expect(spans.find((s) => s.kind === "tool")!.eventId).toBe("result")
    expect(spans.some((s) => s.open || s.failed)).toBe(false)
  })

  it("runs what is still going up to now", () => {
    const waiting = detail({ status: "waiting_input", outcome: undefined }, events.slice(0, 3))
    expect(spansOf(waiting, at(30)).at(-1)).toMatchObject({ kind: "waiting", end: at(30), open: true })
  })

  it("says times and marks an axis in round steps", () => {
    expect([duration(420), duration(3210), duration(42_000), duration(125_000)]).toEqual([
      "420 ms",
      "3.2 s",
      "42 s",
      "2m 05s"
    ])
    expect(ticks(23_000)).toEqual([0, 5000, 10_000, 15_000, 20_000])
  })
})

describe("what a run shows", () => {
  it("adds up model and tool use, and finds the answer", () => {
    expect(totals(detail())).toEqual({ modelCalls: 3, inputTokens: 30, outputTokens: 6, toolCalls: 1 })
    expect(outputOf(detail())).toEqual({ answer: "Bought" })
    expect(outputOf(detail({}, events.slice(0, 3)))).toBeUndefined()
  })

  it("lists the record and the audit log together, in time order", () => {
    const entries = entriesOf(detail())
    expect(entries).toHaveLength(events.length + 1)
    const times = entries.map((e) => Date.parse(e.ts))
    expect(times).toEqual([...times].sort((a, b) => a - b))
    expect(entries.find((e) => e.group === "audit")!.title).toBe("policy:shop.buy: require_approval")
  })

  it("reads as a conversation", () => {
    expect(transcriptOf(detail()).map((i) => i.type)).toEqual([
      "user",
      "agent",
      "user",
      "chose",
      "approval",
      "tool",
      "answer",
      "ended"
    ])
    const running = transcriptOf(detail({ status: "running", outcome: undefined }, events.slice(0, 8)))
    expect(running.at(-1)).toMatchObject({ type: "tool", state: "running" })
  })

  it("shows a trial stopping before its write, with what it would have sent", () => {
    const held: RunEvent = { ...base("held", 15, 1), kind: "would_write", tool: "shop.buy", args: { amount: 5 } }
    const trial = detail({ trial: true, outcome: "would_write" }, [...events.slice(0, 6), held])
    expect(transcriptOf(trial).slice(-2)).toEqual([
      { id: "held", type: "held", tool: "shop.buy", args: { amount: 5 } },
      { id: "ended", type: "ended", outcome: "would_write" }
    ])
    expect(spansOf(trial, at(999)).at(-1)).toMatchObject({ kind: "mark", label: "Would call shop.buy" })
    const entry = entriesOf(trial).find((e) => e.id === "held")
    expect([entry?.group, entry?.title, entry?.failed]).toEqual([
      "tools",
      "Would call shop.buy: not called, this is a trial",
      undefined
    ])
  })

  it("shows a test answering from its recording, and where the recording ran out", () => {
    const replayed: RunEvent = { ...(events[7] as Extract<RunEvent, { kind: "tool_call" }>), replayed: true }
    const missing: RunEvent = {
      ...base("missing", 22, 2),
      kind: "not_recorded",
      what: "call",
      tool: "shop.list",
      args: { q: "x" }
    }
    const test = detail({ trial: true, outcome: "unrecorded", summary: { test: "sha256:1" } }, [
      ...events.slice(0, 7),
      replayed,
      events[8]!,
      missing
    ])
    const entries = entriesOf(test)
    expect(entries.find((e) => e.id === "call")?.title).toBe("shop.buy, answered from the recording")
    expect(entries.find((e) => e.id === "missing")).toMatchObject({
      group: "tools",
      title: "Not in the recording: shop.list",
      failed: true
    })
    expect(transcriptOf(test).at(-2)).toEqual({
      id: "missing",
      type: "problem",
      text: "The test stopped here. Not in the recording: shop.list."
    })
    expect(spansOf(test, at(999)).at(-1)).toMatchObject({ kind: "mark", failed: true })
  })

  it("links web addresses and nothing else", () => {
    expect(linked("See https://example.com/i/7. javascript:alert(1)")).toEqual([
      { text: "See " },
      { text: "https://example.com/i/7", href: "https://example.com/i/7" },
      { text: ". javascript:alert(1)" }
    ])
  })

  it("reads bold and nothing else, so markup in a reply stays text", () => {
    expect(linked("**Jazz Week** <b>x</b> **https://example.com/i/7** 2 ** 3")).toEqual([
      { text: "Jazz Week", strong: true },
      { text: " <b>x</b> " },
      { text: "https://example.com/i/7", href: "https://example.com/i/7", strong: true },
      { text: " 2 ** 3" }
    ])
  })
})

describe("keeping a run as a test", () => {
  it("checks the answer of a run that answered, and the write a trial stopped at", () => {
    expect(keptEndOf(detail())).toEqual({ what: "its answer", fields: { answer: "Bought" } })
    const held: RunEvent = { ...base("held", 15, 1), kind: "would_write", tool: "shop.buy", args: { amount: 5 } }
    expect(keptEndOf(detail({ trial: true, outcome: "would_write" }, [...events.slice(0, 6), held]))).toEqual({
      what: "what it would send to shop.buy",
      fields: { amount: 5 }
    })
    expect(keptEndOf(detail({}, events.slice(0, 3)))).toBeUndefined()
  })

  it("proposes short values as they are, lists in any order, and leaves long text unchecked", () => {
    const long = "x".repeat(81)
    const rows = proposeExpectations({ id: "I-1", n: 2, ok: false, items: ["b", "a"], text: long, nested: { a: 1 } })
    expect(rows).toEqual([
      { field: "id", include: true, match: "equals", value: "I-1" },
      { field: "n", include: true, match: "equals", value: "2" },
      { field: "ok", include: true, match: "equals", value: "false" },
      { field: "items", include: true, match: "same_items", value: "b, a" },
      { field: "text", include: false, match: "contains", value: long }
    ])
    expect(expectationsOf([...rows, { field: "empty", include: true, match: "contains", value: " " }])).toEqual({
      id: { match: "equals", value: "I-1" },
      n: { match: "equals", value: "2" },
      ok: { match: "equals", value: "false" },
      items: { match: "same_items", value: "b, a" }
    })
  })

  it("suggests an id from what the run was given", () => {
    expect(suggestedTestId(detail())).toBe("find-one")
    const none: RunEvent = { ...base("input", 0), kind: "input", agentId: "a", requester: "dave", input: { n: 1 } }
    expect(suggestedTestId(detail({}, [none]))).toBe("kept-run")
  })
})
