import type { Agent, SavedAgentSchema, ScopeViewSchema } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { listed } from "./AgentsPage"
import { ownKeys } from "./KeysPage"
import { looksLikeRunId } from "./RunsPage"

const saved = (id: string, name: string) => ({ id, spec: { name } }) as typeof SavedAgentSchema.Type
const registered = (id: string, name: string, source?: "console") =>
  ({ id, name, ...(source === undefined ? {} : { source }) }) as Agent

describe("the list of agents", () => {
  it("has those made here first, then those from git, each by name", () => {
    const all = listed([saved("b", "Zoe"), saved("a", "Ada")], [registered("g", "Weekly"), registered("h", "Desk")])
    expect(all.map((l) => `${l.from} ${l.id}`)).toEqual(["here a", "here b", "git h", "git g"])
  })
  it("has one made here once, though the worker that serves it registers it too", () => {
    expect(listed([saved("a", "Ada")], [registered("a", "Ada", "console")]).map((l) => l.from)).toEqual(["here"])
  })
  it("does not call one from git what a worker still serves of an agent deleted here", () => {
    expect(listed([], [registered("a", "Ada", "console")])).toEqual([])
  })
})

describe("a job's keys, folded", () => {
  const job = (own: Record<string, string>) =>
    ({
      level: "job",
      scopeId: "daily",
      slots: ["llm.anthropic.apiKey", "db.shop.url"].map((slot) => ({
        slot,
        ...(own[slot] === undefined ? {} : { own: { secret: own[slot] } })
      }))
    }) as unknown as typeof ScopeViewSchema.Type
  it("says what is set for the job itself", () => {
    expect(ownKeys(job({ "db.shop.url": "db-acme" }))).toBe("Database login: shop is db-acme")
  })
  it("says so when nothing is", () => {
    expect(ownKeys(job({}))).toBe("nothing of its own: it uses what is set above")
  })
})

describe("a search that may be a run's id", () => {
  it.each(["run-refund-check-1700000000000-abcd", "trial-helper-17", "test-orders-1"])(
    "takes %s",
    (id) => expect(looksLikeRunId(id)).toBe(true)
  )
  it.each(["run", "run-", "erin", "run a job", "order-123"])(
    "does not take %s",
    (text) => expect(looksLikeRunId(text)).toBe(false)
  )
})
