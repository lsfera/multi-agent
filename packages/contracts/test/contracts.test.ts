import { Schema } from "effect"
import { describe, expect, it } from "vitest"
import { ApprovalSchema, RunSchema, RunUpdateSchema } from "../src/index"

const ok = (s: Schema.Decoder<unknown>, v: unknown) => Schema.decodeUnknownExit(s)(v)._tag === "Success"

describe("wire contracts", () => {
  const run = {
    id: "r1",
    tenant: "acme",
    agentId: "a",
    status: "running",
    startedAt: "2026-12-12T00:00:00Z",
    requester: "u",
    summary: { orderId: "o1", amount: 5 }
  }
  it("accepts a well-formed run and rejects a bad status, an empty tenant or a nested summary", () => {
    expect(ok(RunSchema, run)).toBe(true)
    expect(ok(RunSchema, { ...run, status: "exploded" })).toBe(false)
    expect(ok(RunSchema, { ...run, tenant: "" })).toBe(false)
    expect(ok(RunSchema, { ...run, summary: { nested: { a: 1 } } })).toBe(false)
  })
  it("the runtime's update shape only allows known outcomes", () => {
    const u = {
      runId: "r1",
      tenant: "acme",
      agentId: "a",
      requester: "u",
      status: "failed",
      startedAt: "t",
      summary: {}
    }
    expect(ok(RunUpdateSchema, { ...u, outcome: "denied" })).toBe(true)
    expect(ok(RunUpdateSchema, { ...u, outcome: "whatever" })).toBe(false)
  })
  it("an approval needs a non-empty id and a known status", () => {
    const a = { id: "ap1", runId: "r1", tenant: "acme", requester: "u", amount: 5, status: "pending" }
    expect(ok(ApprovalSchema, a)).toBe(true)
    expect(ok(ApprovalSchema, { ...a, id: "" })).toBe(false)
    expect(ok(ApprovalSchema, { ...a, status: "maybe" })).toBe(false)
  })
})
