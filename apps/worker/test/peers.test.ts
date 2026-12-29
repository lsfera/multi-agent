// A worker's client of peers against a peer over real HTTP, which asks for input: the worker cannot answer, so it is
// told to stop and its task has failed. The peer is a small JSON-RPC server written by hand.
import { staticSecrets } from "@agent-platform/arc-config"
import { Peers, type PeerTask } from "@agent-platform/arc-runtime"
import { Effect, Logger } from "effect"
import { createServer } from "node:http"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { a2aPeers } from "../src/peers"

const QUESTION = "Which warehouse, the one holding secret-stock-77?"

/** How the peer takes being told to stop. */
let onCancel: "stops" | "refuses" | "hangs" = "stops"
/** What it was asked to do, in order. */
let asked: Array<{ method: string; id?: string }> = []

const task = (state: string) => ({
  id: "task-1",
  contextId: "c-1",
  status: { state, message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: QUESTION }] } }
})

let url = ""
const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json")
  if (request.method === "GET") {
    return response.end(JSON.stringify({
      name: "Stock",
      description: "Says what is in stock",
      version: "1",
      supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
      capabilities: { streaming: false, pushNotifications: false },
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "stock", name: "Stock", description: "Says what is in stock", tags: [] }]
    }))
  }
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const { id, method, params } = JSON.parse(body) as { id: unknown; method: string; params: { id?: string } }
    asked.push({ method, ...(params.id === undefined ? {} : { id: params.id }) })
    const answer = (result: object) => response.end(JSON.stringify({ jsonrpc: "2.0", id, ...result }))
    if (method === "SendMessage") return answer({ result: { task: task("TASK_STATE_INPUT_REQUIRED") } })
    if (method === "GetTask") return answer({ result: task("TASK_STATE_INPUT_REQUIRED") })
    if (onCancel === "stops") return answer({ result: task("TASK_STATE_CANCELED") })
    if (onCancel === "refuses") return answer({ error: { code: -32002, message: QUESTION } })
  })
})

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
})
afterAll(() => {
  server.closeAllConnections()
  server.close()
})
beforeEach(() => {
  asked = []
  onCancel = "stops"
})

/** What the worker's peers give for one call, and what they logged on the way. */
const call = async (use: (peers: typeof Peers.Service) => Effect.Effect<PeerTask, unknown>) => {
  const logged: string[] = []
  const peer = {
    id: "stock",
    card: `${url}.well-known/agent-card.json`,
    skill: "stock",
    secret: "a2a-stock",
    description: "Says what is in stock",
    classification: "internal" as const,
    capability: "stock.ask",
    timeoutSeconds: 3600
  }
  const answer = await Effect.runPromise(
    Effect.flatMap(Peers, use).pipe(
      Effect.provide(a2aPeers([peer], staticSecrets({ "a2a-stock": ["token"] }), new Set())),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push(JSON.stringify(message)))]))
    )
  )
  return { answer, logged }
}

const send = (p: typeof Peers.Service) => p.send({ peer: "stock", messageId: "m-1", task: "how many?", hops: 1 })
const failed = { id: "task-1", state: "failed", status: "input_required", output: { text: QUESTION } }

describe("a peer that asks for input", () => {
  it.each([["sending", send], ["reading", (p: typeof Peers.Service) => p.get("stock", "task-1")]] as const)(
    "is told to stop when %s finds it so, and its task has failed with the question",
    async (_, use) => {
      const { answer, logged } = await call(use)
      expect(answer).toEqual(failed)
      expect(asked.at(-1)).toEqual({ method: "CancelTask", id: "task-1" })
      expect(logged).toEqual([])
    }
  )

  it.each(["refuses", "hangs"] as const)("gives that answer also when the peer %s to stop, and soon", async (how) => {
    onCancel = how
    const began = Date.now()
    const { answer, logged } = await call(send)
    // A request is given 20 s: telling it to stop, 5.
    expect(Date.now() - began).toBeLessThan(10_000)
    expect(answer).toEqual(failed)
    expect(asked.map((a) => a.method)).toEqual(["SendMessage", "CancelTask"])
    expect(logged.join()).toContain("peer stock: it asks for input and could not be told to stop")
    expect(logged.join()).not.toContain("secret-stock-77")
  })
})
