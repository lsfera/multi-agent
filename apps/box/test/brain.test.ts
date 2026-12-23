// The worker asking a box, against running the same step itself: same request to the model, same proposal, same trace.
import {
  BoxBrain,
  LlmBrain,
  ModelFailed,
  ModelGateway,
  type ModelGatewayService,
  type ModelRequest,
  type ModelResponse,
  requestKey,
  routingGateway,
  scriptedGateway,
  toolCall
} from "@agent-platform/arc-llm"
import { Brain, type BrainContext, type BrainFailed, ToolFailed } from "@agent-platform/arc-runtime"
import { Effect, Layer, Tracer } from "effect"
import { createServer, type Server } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import { boxServer } from "../src/server"
import { reply } from "../src/step"

const spec = {
  id: "stock-assistant",
  name: "Stock assistant",
  description: "Answers questions about stock",
  riskTier: "standard" as const,
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string" as const, description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 1000 },
  model: { provider: "ollama", id: "stand-in" }
}
const catalog = {
  "stock.listItems": {
    descriptor: {
      name: "stock.listItems",
      description: "Items",
      sideEffect: "read" as const,
      classification: "internal" as const,
      capability: "stock.read",
      parameters: { warehouse: { type: "string" as const, required: false } }
    },
    impl: () => Effect.fail(new ToolFailed({ tool: "stock.listItems", cause: "no step calls it here" }))
  }
}
const context: BrainContext = {
  agentId: "stock-assistant",
  tenant: "acme",
  input: { question: "What is out?" },
  step: 2,
  history: [
    { tool: "stock.listItems", args: {}, note: "Looked.", result: { data: [{ id: "I-1", count: 0 }] } },
    { args: {}, error: "you did not call a tool: call exactly one" }
  ]
}

const servers: Server[] = []
afterEach(() => servers.splice(0).forEach((s) => s.close()))

const listen = async (server: Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  return new URL(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`)
}

const box = (gateway: ModelGatewayService) =>
  listen(
    boxServer((body, signal) =>
      Effect.runPromise(reply(body).pipe(Effect.provideService(ModelGateway, gateway)), { signal })
    )
  )

const boxBrain = (url: URL, agent: typeof spec = spec, defaultProvider = "anthropic") =>
  BoxBrain([agent], catalog, { url, defaultProvider })
const ownBrain = (gateway: ModelGatewayService) =>
  LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, gateway)))

/** One step, with the spans of its model call. */
const step = async (brain: Layer.Layer<Brain>) => {
  const spans: Tracer.NativeSpan[] = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  const result = await Effect.runPromise(
    Effect.gen(function*() {
      return yield* (yield* Brain).next(context)
    }).pipe(
      Effect.map((proposal) => ({ proposal, failure: undefined as BrainFailed | undefined })),
      Effect.catchTag("BrainFailed", (failure) => Effect.succeed({ proposal: undefined, failure })),
      Effect.provide(brain),
      Effect.provideService(Tracer.Tracer, tracer)
    )
  )
  const chat = spans.filter((s) => s.name === "gen_ai.chat").map((s) => Object.fromEntries(s.attributes))
  return { ...result, chat }
}

/** A model that gives one answer and keeps what it was asked. */
const model = (answer: ModelResponse) => {
  const asked: ModelRequest[] = []
  const gateway = scriptedGateway((request) => {
    asked.push(request)
    return answer
  })
  return { asked, gateway }
}
const usage = { inputTokens: 100, outputTokens: 20 }

describe("a step run in the box", () => {
  it.each([
    ["a tool call", toolCall("stock__listItems", { note_to_self: "Look again.", warehouse: "north" })],
    ["a result", toolCall("finish_run", { answer: "I-1" })],
    ["a result that does not fit", toolCall("finish_run", { answer: 7 })],
    ["no call at all", { text: "Let me think.", stop: "end", usage } satisfies ModelResponse],
    ["a refusal", { text: "", stop: "refusal", usage } satisfies ModelResponse]
  ])("asks the model and reads %s as the worker would", async (_, answer) => {
    const here = model(answer)
    const there = model(answer)
    const own = await step(ownBrain(here.gateway))
    const boxed = await step(boxBrain(await box(there.gateway)))

    expect(there.asked.map(requestKey)).toEqual(here.asked.map(requestKey))
    expect(boxed.proposal).toEqual(own.proposal)
    expect(boxed.failure?.retryable).toBe(own.failure?.retryable)
    // The same trace, but for saying where the step ran.
    expect(boxed.chat).toEqual([{ ...own.chat[0], "arc.runtime": "box" }])
    expect(boxed.chat[0]).toMatchObject({
      "arc.model.request_hash": requestKey(here.asked[0]!),
      "gen_ai.usage.input_tokens": 100
    })
  })

  it("says whether trying again may help", async () => {
    const failing = (retryable: boolean): ModelGatewayService => ({
      complete: () => Effect.fail(new ModelFailed({ cause: "no", retryable }))
    })
    for (const retryable of [true, false]) {
      const boxed = await step(boxBrain(await box(failing(retryable))))
      expect(boxed.failure).toMatchObject({ retryable, cause: "the box: model call failed: no" })
      // What was asked is on the trace although nothing came back.
      expect(boxed.chat[0]).toHaveProperty("arc.model.request_hash")
    }
    const nobody = await step(boxBrain(new URL("http://127.0.0.1:1")))
    expect(nobody.failure?.retryable).toBe(true)
  })

  it("is not moved to another provider by the box", async () => {
    const there = model(toolCall("finish_run", { answer: "I-1" }))
    const url = await box(routingGateway("ollama", { ollama: there.gateway }))
    const unnamed = { ...spec, model: { id: "stand-in" } } as typeof spec
    const boxed = await step(boxBrain(url, unnamed, "anthropic"))
    expect(boxed.failure).toMatchObject({ retryable: false })
    expect(String(boxed.failure?.cause)).toContain("no model provider named anthropic")
    expect(there.asked).toEqual([])
  })

  it("follows no redirect and accepts nothing but the contract", async () => {
    let reached = 0
    const elsewhere = await listen(createServer((_, response) => {
      reached++
      response.end()
    }))
    const redirecting = await listen(createServer((_, response) => {
      response.writeHead(307, { location: elsewhere.href }).end()
    }))
    expect((await step(boxBrain(redirecting))).failure).toBeDefined()
    expect(reached).toBe(0)

    // A bare proposal, as from a box of another version.
    const bare = await listen(createServer((_, response) => {
      response.end(JSON.stringify({ type: "finish", output: { answer: "I-1" } }))
    }))
    expect((await step(boxBrain(bare))).failure).toMatchObject({ retryable: false })
    const huge = await listen(createServer((_, response) => response.end("x".repeat(9 * 1024 * 1024))))
    expect(String((await step(boxBrain(huge))).failure?.cause)).toContain("too large")
  })
})
