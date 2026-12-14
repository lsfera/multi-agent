import type { Recording } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { canonical, recordedAnswer, recordedDecision } from "../src/replay"

const recording: Recording = {
  calls: [
    { tool: "t.get", args: { id: "1", shelf: "B" }, ok: true, result: { count: 1 } },
    { tool: "t.get", args: { shelf: "B", id: "1" }, ok: true, result: { count: 2 } },
    { tool: "t.get", args: { id: "2" }, ok: false, problem: "the tool call failed" }
  ],
  replies: [],
  approvals: [{ tool: "t.put", args: { id: "1", amount: 5 }, approved: false }]
}

describe("answering a test from its recording", () => {
  it("reads arguments the same whatever order their keys came in", () => {
    expect(canonical({ b: [1, { d: 1, c: 2 }], a: "x" })).toBe(`{"a":"x","b":[1,{"c":2,"d":1}]}`)
    expect(canonical({ a: undefined, b: null })).toBe(`{"b":null}`)
  })

  it("gives the nth same call the nth recorded answer, then the last again", () => {
    const seen = new Map<string, number>()
    const answer = () => recordedAnswer(recording, seen, "t.get", { shelf: "B", id: "1" })
    expect([answer(), answer(), answer()].map((a) => a?.ok && a.result)).toEqual([
      { count: 1 },
      { count: 2 },
      { count: 2 }
    ])
    expect(recordedAnswer(recording, seen, "t.get", { id: "2" })).toMatchObject({ ok: false })
  })

  it("has nothing for a call it did not record, by tool or by arguments", () => {
    const seen = new Map<string, number>()
    expect(recordedAnswer(recording, seen, "t.get", { id: "3" })).toBeUndefined()
    expect(recordedAnswer(recording, seen, "t.other", { id: "1", shelf: "B" })).toBeUndefined()
    expect(seen.size).toBe(0)
  })

  it("decides an approval as it was decided, and has nothing for another call", () => {
    expect(recordedDecision(recording, "t.put", { amount: 5, id: "1" })).toBe(false)
    expect(recordedDecision(recording, "t.put", { amount: 6, id: "1" })).toBeUndefined()
  })
})
