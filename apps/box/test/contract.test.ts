// The contract against this box in process, and the contract against itself: the cases fit the schemas, and the schemas
// turn away what the box does.
import { InvocationSchema, ModelGateway, openAICompatGateway, routingGateway } from "@agent-platform/arc-llm"
import { Effect, Schema } from "effect"
import type { Server } from "node:http"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { boxServer } from "../src/server"
import { reply } from "../src/step"
import { all, type Drive, harness, invocationOf, itKeepsTheContract, misfit, sendsInvocation } from "./conformance"

const servers: Server[] = []
const listen = async (server: Server) => {
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  return `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`
}

let drive: Drive
beforeAll(async () => {
  const model = await listen(harness.standIn())
  // As main.ts wires it, for a box that serves "ollama".
  const gateway = routingGateway("ollama", { ollama: openAICompatGateway({ baseUrl: `${model}/v1` }) })
  const box = await listen(
    boxServer((body, signal) =>
      Effect.runPromise(reply(body).pipe(Effect.provideService(ModelGateway, gateway)), { signal })
    )
  )
  drive = (exchange) => harness.drive(model, box, exchange)
})
afterAll(() => servers.forEach((s) => s.close()))

describe("the box, in process", () => itKeepsTheContract(() => drive))

describe("the schemas", () => {
  const invocations = all.filter(sendsInvocation)

  it.each(invocations)("say what the box does about the request: $name", (c) => {
    const turnedAway = c.schema === "rejects"
    expect(misfit("Invocation", invocationOf(c)).length > 0).toBe(turnedAway)
  })

  it("take what the worker's and the box's own types take", () => {
    for (const c of invocations.filter((c) => c.expect.status !== 400)) {
      expect(() => Schema.decodeUnknownSync(InvocationSchema)(invocationOf(c))).not.toThrow()
    }
  })

  it("name every shape a case is checked against", () => {
    expect(misfit("Proposal", { type: "tool" })).not.toEqual([])
    expect(misfit("Answer", { proposal: { type: "finish", output: {} } })).not.toEqual([])
    expect(misfit("Refusal", { error: "no" })).not.toEqual([])
    expect(misfit("Health", { status: "Sick" })).not.toEqual([])
  })
})
