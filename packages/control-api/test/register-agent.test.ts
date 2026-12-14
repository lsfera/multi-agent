import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { MemoryStore, registerAgent } from "../src/index"

const declaration = {
  id: "a",
  name: "A",
  description: "d",
  riskTier: "standard",
  tools: [],
  limits: { maxSteps: 1, approvalTimeoutMs: 1000 }
}

describe("registerAgent", () => {
  it("keeps the agent for the tenant", async () => {
    const store = new MemoryStore()
    await Effect.runPromise(registerAgent(store, "acme", declaration))
    expect(store.agents.map((a) => a.id)).toEqual(["a"])
  })

  it("reports a bad tenant as a bad request, not as the store being down", async () => {
    const out = await Effect.runPromise(Effect.flip(registerAgent(new MemoryStore(), "", declaration)))
    expect(out._tag).toBe("BadRequest")
  })
})
