// Use case 04 through the real workflow, control API and REST server. The first test scripts the model and always runs.
// The second asks a local Ollama model and runs only when OLLAMA_MODEL is set, so CI never depends on a model.
import { scriptedGateway, toolCall } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ollama } from "../src/ollama"
import { QUESTION, runParcels } from "../src/scenario"

describe("the parcels assistant", () => {
  it("filters through the API with its key, and never shows the model the key", async () => {
    const gateway = scriptedGateway((_, n) =>
      n === 0
        ? toolCall("parcels__listParcels", { status: "lost" })
        : toolCall("finish_run", { answer: "Two parcels", parcelIds: "P-1003,P-1007", totalValueEur: 200 })
    )
    const run = await Effect.runPromise(runParcels({ gateway, model: "scripted", question: QUESTION }))
    expect(run.result.status).toBe("succeeded")
    expect(run.received).toEqual([{ url: "/v1/parcels?status=lost", key: run.key }])
    const seen = run.requests[1]!.user
    expect(seen).toContain("P-1007")
    expect(seen).not.toContain("P-1001")
    expect(JSON.stringify(run.requests)).not.toContain(run.key)
    expect(run.audit.map((a) => a.step)).toContain("spec")
  }, 120_000)

  it.skipIf(!process.env.OLLAMA_MODEL)("a local model filters and extracts", async () => {
    const run = await Effect.runPromise(Effect.gen(function*() {
      const { model, gateway } = yield* ollama
      return yield* runParcels({ gateway, model, question: QUESTION })
    }))
    console.log(JSON.stringify({ calls: run.calls, result: run.result }, null, 2))
    expect(run.result.status, JSON.stringify(run.audit)).toBe("succeeded")
    expect(run.received.length).toBeGreaterThan(0)
    expect(String(run.result.output?.parcelIds).split(",").map((x) => x.trim()).sort()).toEqual(["P-1003", "P-1007"])
    expect(run.result.output?.totalValueEur).toBe(200)
  }, 600_000)
})
