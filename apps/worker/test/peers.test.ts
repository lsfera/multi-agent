// A worker's client of peers against a peer over real HTTP, which asks for input: the worker cannot answer, so it is
// told to stop and its task has failed. And what its log says of a call that failed: what kind of failure it was, and
// nothing the peer said. The peer is a small JSON-RPC server written by hand.
import { staticSecrets } from "@agent-platform/arc-config"
import { type PeerFailed, Peers } from "@agent-platform/arc-runtime"
import { Effect, Logger } from "effect"
import { createServer, type ServerResponse } from "node:http"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { a2aPeers } from "../src/peers"

const QUESTION = "Which warehouse, the one holding secret-stock-77?"

/** How the peer takes being told to stop. */
let onCancel: "stops" | "refuses" | "hangs" = "stops"
/** What it was asked to do, in order. */
let asked: Array<{ method: string; id?: string }> = []
/** An HTTP answer given in place of the peer's own. `hangs`: none at all. */
type Instead = { status?: number; headers?: Record<string, string>; body: string } | "hangs"
let insteadOfCard: Instead | undefined
let insteadOfAnswer: Instead | { error: object } | undefined
/** Changes to the card it gives. */
let cardSays: object = {}
/** How long it takes to give its card, and to answer a message or a read. */
let slow = { card: 0, answer: 0 }

const task = (state: string) => ({
  id: "task-1",
  contextId: "c-1",
  status: { state, message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: QUESTION }] } }
})

const after = (ms: number, run: () => void) => ms === 0 ? run() : void setTimeout(run, ms)

const instead = (response: ServerResponse, given: Instead) => {
  if (given === "hangs") return
  response.writeHead(given.status ?? 200, given.headers).end(given.body)
}

let url = ""
const server = createServer((request, response) => {
  response.setHeader("content-type", "application/json")
  if (request.method === "GET") {
    return after(slow.card, () => {
      if (insteadOfCard !== undefined) return instead(response, insteadOfCard)
      response.end(JSON.stringify({
        name: "Stock",
        description: "Says what is in stock",
        version: "1",
        supportedInterfaces: [{ url, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
        capabilities: { streaming: false, pushNotifications: false },
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        skills: [{ id: "stock", name: "Stock", description: "Says what is in stock", tags: [] }],
        ...cardSays
      }))
    })
  }
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const { id, method, params } = JSON.parse(body) as { id: unknown; method: string; params: { id?: string } }
    asked.push({ method, ...(params.id === undefined ? {} : { id: params.id }) })
    const answer = (result: object) => response.end(JSON.stringify({ jsonrpc: "2.0", id, ...result }))
    if (method !== "CancelTask") {
      return after(slow.answer, () => {
        if (insteadOfAnswer === undefined) {
          const asks = task("TASK_STATE_INPUT_REQUIRED")
          return answer({ result: method === "SendMessage" ? { task: asks } : asks })
        }
        if (typeof insteadOfAnswer === "object" && "error" in insteadOfAnswer) return answer(insteadOfAnswer)
        instead(response, insteadOfAnswer)
      })
    }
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
  insteadOfCard = undefined
  insteadOfAnswer = undefined
  cardSays = {}
  slow = { card: 0, answer: 0 }
})

/** What the worker's peers give for one call, and what they logged on the way. */
const call = async <A>(
  use: (peers: typeof Peers.Service) => Effect.Effect<A, unknown>,
  { at = url, limits }: { at?: string; limits?: Parameters<typeof a2aPeers>[3] } = {}
) => {
  const logged: string[] = []
  const peer = {
    id: "stock",
    card: `${at}.well-known/agent-card.json`,
    skill: "stock",
    secret: "a2a-stock",
    description: "Says what is in stock",
    classification: "internal" as const,
    capability: "stock.ask",
    timeoutSeconds: 3600
  }
  const answer = await Effect.runPromise(
    Effect.flatMap(Peers, use).pipe(
      Effect.provide(a2aPeers([peer], staticSecrets({ "a2a-stock": ["token"] }), new Set(), limits)),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push([message].flat().join(" ")))]))
    )
  )
  return { answer, logged }
}

const send = (p: typeof Peers.Service) => p.send({ peer: "stock", messageId: "m-1", task: "how many?", hops: 1 })
const reading = (p: typeof Peers.Service) => p.get("stock", "task-1")
const failed = { id: "task-1", state: "failed", status: "input_required", output: { text: QUESTION } }

describe("a peer that asks for input", () => {
  it.each([["sending", send], ["reading", reading]] as const)(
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

const SECRET = "secret-stock-77"

/** A call that failed: what the run is told of it, and what the log says. */
const failing = async (options?: Parameters<typeof call>[1]) => {
  const { answer, logged } = await call((p) => Effect.flip(send(p)), options)
  const error = answer as PeerFailed
  expect(`${error.message} ${JSON.stringify(error)} ${logged.join()}`).not.toContain("secret-stock")
  return { error, logged }
}

const refusal = (code: unknown, message = SECRET) => ({ error: { code, message, data: [{ reason: SECRET }] } })

describe("what the log says of a call that failed", () => {
  it.each<[string, NonNullable<typeof insteadOfAnswer>, string, boolean?]>([
    ["refuses with an error of the protocol's", refusal(-32001), "it answered with the error TASK_NOT_FOUND (-32001)"],
    ["refuses the request itself", refusal(-32602), "it answered with the error INVALID_PARAMS (-32602)", true],
    ["gives a code of its own", refusal(-32050), "it answered with the error code -32050"],
    ["gives a word for a code", refusal(SECRET), "it answered with an error whose code is not one"],
    ["gives a long number for a code", refusal(4111111111111111), "it answered with an error whose code is not one"],
    ["is busy", refusal(-32602, `busy: ${SECRET}`), "it is busy, and takes no more calls just now", true],
    ["answers HTTP 500", { status: 500, body: `${SECRET} broke` }, "it answered HTTP 500"],
    ["answers HTTP 401 with JSON", { status: 401, body: `{"why":"${SECRET}"}` }, "it answered HTTP 401"],
    [
      "redirects",
      { status: 302, headers: { location: `http://127.0.0.1:1/?k=${SECRET}` }, body: "" },
      "it answered with a redirect, which is not followed"
    ],
    ["answers what is not JSON", { body: SECRET }, "the call failed (SyntaxError)"],
    ["answers what is not the protocol's", { body: `{"jsonrpc":"${SECRET}"}` }, "the call failed (Error)"]
  ])("when the peer %s", async (_, given, line, refused = false) => {
    insteadOfAnswer = given
    const { error, logged } = await failing()
    expect(logged).toEqual([`peer stock: ${line}`])
    expect(error.refused).toBe(refused)
  })

  it("when the peer does not answer in time", async () => {
    insteadOfAnswer = "hangs"
    const { logged } = await failing({ limits: { requestMs: 500 } })
    expect(logged).toEqual(["peer stock: no answer in time"])
  })

  it("when the peer is not there", async () => {
    const gone = createServer()
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve))
    const { port } = gone.address() as { port: number }
    await new Promise((resolve) => gone.close(resolve))
    const { logged } = await failing({ at: `http://127.0.0.1:${port}/${SECRET}/` })
    expect(logged).toEqual(["peer stock: the connection failed (ECONNREFUSED)"])
  })

  const offering = (url: string, protocolBinding = "JSONRPC") => ({
    supportedInterfaces: [{ url, protocolBinding, protocolVersion: "1.0" }]
  })

  it.each<[string, () => void, string]>([
    ["is not found", () => insteadOfCard = { status: 404, body: SECRET }, "it answered HTTP 404 for its card"],
    ["is not JSON", () => insteadOfCard = { body: SECRET }, "its card is not JSON"],
    ["is JSON of something else", () => insteadOfCard = { body: "null" }, "its card cannot be read (TypeError)"],
    [
      "offers nothing we speak",
      () => cardSays = offering(url, SECRET),
      "its card offers no interface that is spoken here"
    ],
    [
      "offers another skill",
      () => cardSays = { skills: [{ id: SECRET, name: SECRET, description: SECRET, tags: [] }] },
      "its card does not offer the skill stock"
    ],
    ["points elsewhere", () => cardSays = offering(`http://${SECRET}.test/`), "its card points to another host"],
    ["gives no address", () => cardSays = offering(SECRET), "its card gives an address that is not one"]
  ])("when its card %s", async (_, set, line) => {
    set()
    const { error, logged } = await failing()
    expect(logged).toEqual([`peer stock: ${line}`])
    expect(error.refused).toBe(false)
  })
})

// The activity that asks has 1 minute for a send and 30 s for a read: a peer that is slow and then does not answer
// its being told to stop must not take the question with it. The same here, in seconds.
describe("the time left for telling a peer to stop", () => {
  it.each([
    ["to give its card, when sending", { card: 2000, answer: 0 }, send, { sendLeftMs: 3000, getLeftMs: 60_000 }],
    ["to give its card, when reading", { card: 2000, answer: 0 }, reading, { sendLeftMs: 60_000, getLeftMs: 3000 }],
    ["to answer, when sending", { card: 0, answer: 2000 }, send, { sendLeftMs: 3000, getLeftMs: 60_000 }],
    ["to answer, when reading", { card: 0, answer: 2000 }, reading, { sendLeftMs: 60_000, getLeftMs: 3000 }]
  ])("is counted from the start of the call: a peer slow %s", async (_, delays, use, left) => {
    slow = delays
    onCancel = "hangs"
    const began = Date.now()
    const { answer } = await call(use, { limits: { ...left, cancelMs: 8000 } })
    // 3 s as it is. 10 s with the cancel's own time only, 5 s when counted from after the card was read.
    expect(Date.now() - began).toBeLessThan(4500)
    expect(answer).toEqual(failed)
    expect(asked.at(-1)).toEqual({ method: "CancelTask", id: "task-1" })
  })
})
