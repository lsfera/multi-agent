import { staticSecrets } from "@agent-platform/arc-config"
import { Effect, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { scopedModelKey } from "../src/model-keys"

const key = (answer: unknown, scope: { provider?: string } = {}, status = 200) => {
  const asked: unknown[] = []
  const lookup = scopedModelKey({
    apiUrl: "http://api",
    ingestToken: "t",
    defaultProvider: "anthropic",
    secrets: staticSecrets({ "llm-acme": ["sk-acme"] }),
    fetch: async (_, init) => {
      asked.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify(answer), { status })
    }
  })
  return { asked, run: Effect.runPromise(Effect.result(lookup({ tenant: "acme", jobId: "j", ...scope }))) }
}

describe("the model key for a run", () => {
  it("asks for the tenant, job and provider, and reads the value locally", async () => {
    const k = key({ secret: "llm-acme" })
    const out = await k.run
    expect(out._tag === "Success" && Redacted.value(out.success.apiKey)).toBe("sk-acme")
    expect(k.asked).toEqual([{ tenant: "acme", jobId: "j", slot: "llm.anthropic.apiKey" }])
  })

  it.each([
    ["nothing is bound", {}, 200, false],
    ["the named secret has no value", { secret: "llm-other" }, 200, false],
    ["the control API is down", {}, 503, true]
  ])("stops the step when %s", async (_, answer, status, retryable) => {
    const out = await key(answer, {}, status).run
    expect(out._tag === "Failure" && out.failure.retryable).toBe(retryable)
  })
})
