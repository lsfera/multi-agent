import {
  ModelFailed,
  ModelGateway,
  type ModelGatewayService,
  type ModelRequest,
  routingGateway,
  scriptedGateway,
  toolCall
} from "@agent-platform/arc-llm"
import { Effect } from "effect"
import type { Server } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import { boxServer, MAX_BODY } from "../src/server"
import { reply } from "../src/step"

const spec = {
  id: "stock-assistant",
  name: "Stock assistant",
  description: "Answers questions about stock",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 1000 },
  model: { provider: "ollama", id: "stand-in" }
}
const tool = {
  name: "stock.listItems",
  description: "Items",
  sideEffect: "read",
  classification: "internal",
  capability: "stock.read",
  parameters: {}
}
const invocation = { spec, tools: [tool], input: { question: "What is out?" }, step: 0, history: [] }

let server: Server | undefined
afterEach(() => void server?.close())

const box = async (gateway: ModelGatewayService) => {
  server = boxServer((body, signal) =>
    Effect.runPromise(reply(body).pipe(Effect.provideService(ModelGateway, gateway)), { signal })
  )
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  const url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
  const invoke = async (body: unknown) => {
    const response = await fetch(`${url}/invocations`, {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() as Record<string, unknown> }
  }
  return { url, invoke }
}

const answers = () => scriptedGateway(() => toolCall("stock__listItems", { note_to_self: "Look first." }))

describe("the box", () => {
  it("answers a health check, and nothing else than it offers", async () => {
    const { url } = await box(answers())
    expect(await (await fetch(`${url}/ping`)).json()).toEqual({ status: "Healthy" })
    expect((await fetch(`${url}/`)).status).toBe(404)
    expect((await fetch(`${url}/invocations`)).status).toBe(404)
  })

  it("proposes the next step from the request alone, keeping nothing for the next one", async () => {
    const asked: ModelRequest[] = []
    const { invoke } = await box(scriptedGateway((request) => {
      asked.push(request)
      return toolCall("stock__listItems", { note_to_self: "Look first." })
    }))
    const first = await invoke(invocation)
    expect(first).toEqual({
      status: 200,
      body: {
        proposal: {
          type: "tool",
          tool: "stock.listItems",
          args: {},
          note: "Look first.",
          usage: { inputTokens: 100, outputTokens: 20 }
        },
        // What was asked and answered, for the caller's trace.
        call: {
          request: asked[0],
          response: expect.objectContaining({ usage: { inputTokens: 100, outputTokens: 20 } })
        }
      }
    })
    await invoke({ ...invocation, input: { question: "Another one" } })
    expect(asked[0]!.system).toContain("Answer from the tools.")
    expect(asked[0]!.user).toContain("What is out?")
    expect(asked[1]!.user).not.toContain("What is out?")
  })

  it("refuses what it cannot run as described", async () => {
    let called = 0
    const { invoke } = await box(scriptedGateway(() => {
      called++
      return toolCall("finish_run", {})
    }))
    for (
      const bad of [
        "{",
        { ...invocation, tools: [] }, // a tool of the spec without its description
        { ...invocation, spec: { id: "x" } },
        { ...invocation, step: -1 },
        { spec }
      ]
    ) expect((await invoke(bad)).status).toBe(400)
    expect((await invoke("x".repeat(MAX_BODY + 1))).status).toBe(413)
    expect(called).toBe(0)
  })

  it("says whether trying again may help", async () => {
    const failing = (retryable: boolean): ModelGatewayService => ({
      complete: () => Effect.fail(new ModelFailed({ cause: "no", retryable }))
    })
    const busy = await box(failing(true))
    expect(await busy.invoke(invocation)).toMatchObject({ status: 503, body: { retryable: true } })
    server!.close()
    const broken = await box(failing(false))
    expect(await broken.invoke(invocation)).toMatchObject({ status: 422, body: { retryable: false } })
    server!.close()
    // A spec that names a provider this box does not serve is not sent to the one it has.
    const other = await box(routingGateway("anthropic", { anthropic: answers() }))
    expect(await other.invoke(invocation)).toMatchObject({ status: 422, body: { retryable: false } })
  })
})
