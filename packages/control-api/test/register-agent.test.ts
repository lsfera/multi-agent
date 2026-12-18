import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { registerAgent } from "../src"
import { tenantId } from "../src/domain/ids"
import { freshStore } from "./support/store"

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
    const { store } = await freshStore()
    await Effect.runPromise(registerAgent(store, "acme", declaration))
    expect((await Effect.runPromise(store.listAgents(tenantId("acme")))).map((a) => a.id)).toEqual(["a"])
  })

  it("reports a bad tenant as a bad request, not as the store being down", async () => {
    const out = await Effect.runPromise(Effect.flip(registerAgent((await freshStore()).store, "", declaration)))
    expect(out._tag).toBe("BadRequest")
  })
})
