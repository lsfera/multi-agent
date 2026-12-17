import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { requestKey } from "../src/model"
import { buildRequest } from "../src/prompt"
import { decodeSpec } from "../src/spec"

const spec = await Effect.runPromise(decodeSpec({
  id: "a",
  name: "A",
  description: "",
  riskTier: "standard",
  instructions: "Answer.",
  tools: [],
  output: {},
  limits: { maxSteps: 2, approvalTimeoutMs: 1000 },
  model: { id: "m" }
}))
const asked = (date?: string) => buildRequest({ spec, descriptors: [], input: {}, step: 0, history: [], date })

describe("the day a run started", () => {
  it("is told among the instructions, and only when it is known", () => {
    expect(asked("2026-03-05").system).toContain("This run started on 2026-03-05 (UTC)")
    expect(asked().system).not.toContain("This run started")
  })

  it("does not change which recording answers", () => {
    expect(requestKey(asked("2026-03-05"))).toBe(requestKey(asked("2027-01-01")))
    expect(requestKey(asked("2026-03-05"))).not.toBe(requestKey(asked()))
  })
})
