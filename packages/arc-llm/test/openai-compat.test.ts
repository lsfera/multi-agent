import { Effect } from "effect"
import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { type ModelRequest, openAICompatGateway } from "../src/index"

// A local mock of the chat completions wire format: no network, no key.
let server: Server
let base = ""
let last: { auth?: string; body?: Record<string, unknown> } = {}
let reply: { status: number; json: unknown } = { status: 200, json: {} }
const readBody = (req: IncomingMessage) =>
  new Promise<string>((ok) => {
    let s = ""
    req.on("data", (c) => (s += c))
    req.on("end", () => ok(s))
  })
beforeAll(async () => {
  server = createServer(async (req, res) => {
    last = { auth: req.headers.authorization, body: JSON.parse(await readBody(req)) }
    res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.json))
  })
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/`
})
afterAll(() => {
  server.close()
})

const req: ModelRequest = {
  model: "llama3.1",
  system: "sys",
  user: "hi",
  maxTokens: 100,
  tools: [{
    name: "tickets__get",
    description: "Get",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] }
  }]
}
const call = (r = req, key?: string) =>
  Effect.runPromise(openAICompatGateway({ baseUrl: base, apiKey: key }).complete(r))
const ok = (message: unknown, finish = "tool_calls") => ({
  status: 200,
  json: { choices: [{ finish_reason: finish, message }], usage: { prompt_tokens: 11, completion_tokens: 3 } }
})

describe("OpenAI-compatible adapter", () => {
  it("sends tools in the chat completions shape and maps a tool call back", async () => {
    reply = ok({ content: null, tool_calls: [{ function: { name: "tickets__get", arguments: "{\"id\":\"T-1\"}" } }] })
    const r = await call(req, "sk-test")
    expect(r).toEqual({
      call: { name: "tickets__get", input: { id: "T-1" } },
      text: "",
      stop: "tool_call",
      usage: { inputTokens: 11, outputTokens: 3 }
    })
    expect(last.auth).toBe("Bearer sk-test")
    expect(last.body).toMatchObject({
      model: "llama3.1",
      tool_choice: "auto",
      tools: [{ type: "function", function: { name: "tickets__get" } }]
    })
  })
  it("sends no auth header without a key (local servers)", async () => {
    reply = ok({ content: "hello" }, "stop")
    expect((await call()).stop).toBe("end")
    expect(last.auth).toBeUndefined()
  })
  it("maps length and content filter to non-tool stops", async () => {
    reply = ok({ content: "" }, "length")
    expect((await call()).stop).toBe("max_tokens")
    reply = ok({ content: "" }, "content_filter")
    expect((await call()).stop).toBe("refusal")
  })
  it("fails closed on malformed tool arguments or an unexpected shape, without retry", async () => {
    reply = ok({ tool_calls: [{ function: { name: "tickets__get", arguments: "{not json" } }] })
    expect(await Effect.runPromise(Effect.flip(Effect.tryPromise(() => call()).pipe(Effect.mapError((e) => e.cause)))))
      .toMatchObject({ retryable: false })
    reply = { status: 200, json: { nope: true } }
    await expect(call()).rejects.toMatchObject({ retryable: false })
  })
  it("retries rate limits and server errors, not bad requests", async () => {
    reply = { status: 429, json: {} }
    await expect(call()).rejects.toMatchObject({ retryable: true })
    reply = { status: 503, json: {} }
    await expect(call()).rejects.toMatchObject({ retryable: true })
    reply = { status: 400, json: {} }
    await expect(call()).rejects.toMatchObject({ retryable: false })
  })
})
