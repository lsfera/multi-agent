// A run whose peer asks for input, under a real worker on a real Temporal server: the worker's client of peers against a
// peer over real HTTP, the run's model scripted and what it reports kept in memory. No agent of ours can answer, so the
// run tells the peer to stop and ends for a person to look, with the question. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import {
  AgentRegistry,
  Brain,
  CedarPolicyLive,
  createRuntimeActivities,
  fixedLimits,
  PeerFailed,
  Peers,
  reporterLayerFromPromises,
  runtimeLayer,
  workflowsPath
} from "@agent-platform/arc-runtime"
import type { RunEvent } from "@agent-platform/contracts"
import { startTemporal, type Temporal } from "@agent-platform/testing"
import { Client, Connection } from "@temporalio/client"
import { NativeConnection, Worker } from "@temporalio/worker"
import { Effect, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { a2aPeers } from "../src/peers"

const QUESTION = "Which warehouse?"

/** Whether the peer asks at once or only when its task is read, and how it takes being told to stop. */
let peer: { asks: "at once" | "when read"; stops: boolean }
let stopped = false
/** What it was asked to do, in order. */
let asked: string[] = []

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
    const { id, method } = JSON.parse(body) as { id: unknown; method: string }
    asked.push(method)
    const answer = (result: object) => response.end(JSON.stringify({ jsonrpc: "2.0", id, ...result }))
    if (method === "CancelTask" && !peer.stops) return answer({ error: { code: -32002, message: "no" } })
    if (method === "CancelTask") stopped = true
    const state = stopped
      ? "TASK_STATE_CANCELED"
      : method === "SendMessage" && peer.asks === "when read"
      ? "TASK_STATE_WORKING"
      : "TASK_STATE_INPUT_REQUIRED"
    const task = {
      id: "task-1",
      contextId: "c-1",
      status: { state, message: { messageId: "q", role: "ROLE_AGENT", parts: [{ text: QUESTION }] } }
    }
    return answer({ result: method === "SendMessage" ? { task } : task })
  })
})

let temporal: Temporal
let native: NativeConnection
let connection: Connection

beforeAll(async () => {
  temporal = await startTemporal()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  native = await NativeConnection.connect({ address: temporal.address })
  connection = await Connection.connect({ address: temporal.address })
}, 300_000)

afterAll(async () => {
  await connection?.close()
  await native?.close()
  server.closeAllConnections()
  server.close()
  await temporal?.stop()
}, 60_000)

beforeEach(() => {
  peer = { asks: "when read", stops: true }
  stopped = false
  asked = []
})

/** The worker's own client of the peer. */
const overHttp = () =>
  a2aPeers(
    [{
      id: "stock",
      card: `${url}.well-known/agent-card.json`,
      skill: "stock",
      secret: "a2a-stock",
      description: "Says what is in stock",
      classification: "internal",
      capability: "stock.ask",
      timeoutSeconds: 3600
    }],
    staticSecrets({ "a2a-stock": ["token"] }),
    new Set()
  )

/** A run of an agent that asks the peer once, to its end. */
const run = async (peers: Layer.Layer<Peers> = overHttp()) => {
  const registry = new AgentRegistry().register(
    {
      id: "orders",
      name: "Orders",
      description: "Orders",
      riskTier: "standard",
      tools: [],
      peers: ["stock"],
      limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
    },
    {}
  )
  const events: RunEvent[] = []
  const audit: Array<{ step: string; outcome: string }> = []
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    tenant: "acme",
    registry,
    policy: CedarPolicyLive,
    limits: fixedLimits(1000),
    peers,
    brain: Layer.succeed(Brain, {
      next: (ctx) =>
        Effect.succeed(
          ctx.history.length === 0
            ? { type: "delegate", tasks: [{ agent: "stock", task: "how many?" }] }
            : { type: "finish", output: ctx.history[0]!.result ?? {} }
        )
    }),
    reporter: reporterLayerFromPromises({
      run: async () => {},
      approval: async () => {},
      audit: async (e) => void audit.push(e),
      event: async (e) => void events.push(e)
    })
  }))
  await ready
  const taskQueue = `asks-${randomUUID()}`
  const worker = await Worker.create({ connection: native, taskQueue, workflowsPath, activities })
  try {
    const result = await worker.runUntil(
      new Client({ connection }).workflow.execute("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{ agentId: "orders", tenant: "acme", requester: "dave", input: {} }]
      })
    )
    return { result, audit, record: events.find((e) => e.kind === "peer") }
  } finally {
    await dispose()
  }
}

/** The worker's client with one of its answers changed on the way. */
const changed = (change: (real: typeof Peers.Service) => Partial<typeof Peers.Service>) =>
  Layer.effect(Peers, Effect.map(Peers, (real) => ({ ...real, ...change(real) }))).pipe(Layer.provide(overHttp()))

const withQuestion = { status: "escalated", output: { text: QUESTION } }

describe("a run whose peer asks for input", () => {
  it("ends for a person to look with the question, and the peer is told to stop", async () => {
    const { record } = await run()
    expect(record).toMatchObject({ taskId: "task-1", ...withQuestion })
    expect(asked).toEqual(["SendMessage", "GetTask", "CancelTask"])
  }, 60_000)

  // The worker may be lost between the peer's answer and its being written into the run's history: Temporal then reads
  // the task again, and the peer must still be asking.
  it("still has the question when the first read of it is lost", async () => {
    let reads = 0
    const { record } = await run(changed((real) => ({
      get: (of, id) =>
        real.get(of, id).pipe(
          Effect.flatMap((task) =>
            ++reads === 1 ? Effect.fail(new PeerFailed({ peer: of, refused: false })) : Effect.succeed(task)
          )
        )
    })))
    expect(reads).toBe(2)
    expect(record).toMatchObject(withQuestion)
    expect(asked).toEqual(["SendMessage", "GetTask", "GetTask", "CancelTask"])
  }, 60_000)

  it("ends the same way when the peer cannot be told to stop", async () => {
    peer = { asks: "at once", stops: false }
    const { record } = await run()
    expect(record).toMatchObject(withQuestion)
    // Told to stop as often as a read or a stop is tried.
    expect(asked).toEqual(["SendMessage", "CancelTask", "CancelTask", "CancelTask"])
  }, 60_000)

  // A worker of before told the peer itself, and called the task failed. It may be read by this workflow during an
  // update.
  it("tells a peer nothing more when the worker says it already did", async () => {
    const { record } = await run(changed((real) => ({
      get: (of, id) =>
        real.get(of, id).pipe(Effect.map((task) => ({ ...task, state: "failed" as const, status: "input_required" })))
    })))
    expect(record).toMatchObject(withQuestion)
    expect(asked).toEqual(["SendMessage", "GetTask"])
  }, 60_000)
})
