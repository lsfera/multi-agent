// A run whose peer asks for input or is stopped while it works, under a real worker on a real Temporal server: the worker's client of peers against a
// peer over real HTTP, the run's model scripted and what it reports kept in memory. No agent of ours can answer, so the
// run tells the peer to stop and ends for a person to look, with the question. And what the audit and the log say of the
// task: its id is the peer's own text, named only when it looks like an id. Needs Docker.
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
import { Client, Connection, type WorkflowHandle } from "@temporalio/client"
import { ApplicationFailure } from "@temporalio/common"
import { NativeConnection, Worker } from "@temporalio/worker"
import { Effect, Layer, Logger } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { a2aPeers } from "../src/peers"

const QUESTION = "Which warehouse?"

/** Whether the peer asks at once, only when its task is read, or never, and how it takes being told to stop. */
let peer: { asks: "at once" | "when read" | "never"; stops: boolean | "hangs" }
let stopped = false
/** The id it gives its task, and its own word for how the task stands. */
let given: { id?: string; word?: string }
/** The ids it was told to stop. */
let cancelled: string[] = []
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
    const { id, method, params } = JSON.parse(body) as { id: unknown; method: string; params: { id?: string } }
    asked.push(method)
    const answer = (result: object) => response.end(JSON.stringify({ jsonrpc: "2.0", id, ...result }))
    if (method === "CancelTask" && peer.stops === "hangs") return
    if (method === "CancelTask" && !peer.stops) return answer({ error: { code: -32002, message: "no" } })
    if (method === "CancelTask") {
      stopped = true
      cancelled.push(params.id!)
    }
    const state = stopped
      ? "TASK_STATE_CANCELED"
      : peer.asks === "never" || method === "SendMessage" && peer.asks === "when read"
      ? "TASK_STATE_WORKING"
      : "TASK_STATE_INPUT_REQUIRED"
    const task = {
      id: given.id,
      contextId: "c-1",
      ...(given.word === undefined ? {} : { metadata: { status: given.word } }),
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
  cancelled = []
  given = { id: "task-1" }
})

/** The worker's own client of the peer. */
const overHttp = (options?: Parameters<typeof a2aPeers>[3]) =>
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
    new Set(),
    options
  )

/** A run of an agent that asks the peer once, to its end. */
const run = async (
  peers: Layer.Layer<Peers> = overHttp(),
  { during, unaudited }: {
    /** What is done to the run while it is under way. */
    during?: (handle: WorkflowHandle) => Promise<void>
    /** The audit of the peer's task cannot be written. */
    unaudited?: boolean
  } = {}
) => {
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
  const logged: string[] = []
  const layer = runtimeLayer({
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
  })
  const logger = Logger.layer([Logger.map(Logger.formatJson, (line) => void logged.push(line))])
  const { activities, dispose, ready } = createRuntimeActivities(Layer.merge(layer, logger))
  await ready
  const taskQueue = `asks-${randomUUID()}`
  const worker = await Worker.create({
    connection: native,
    taskQueue,
    workflowsPath,
    activities: unaudited
      ? {
        ...activities,
        audit: (r: Parameters<typeof activities.audit>[0]) =>
          r.step === "peer:stock"
            ? Promise.reject(ApplicationFailure.nonRetryable("no audit"))
            : activities.audit(r)
      }
      : activities
  })
  try {
    const result = await worker.runUntil(async () => {
      const handle = await new Client({ connection }).workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{ agentId: "orders", tenant: "acme", requester: "dave", input: {} }]
      })
      await during?.(handle)
      return handle.result()
    })
    return { result, audit, logged: logged.join("\n"), record: events.find((e) => e.kind === "peer") }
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

const told = (method: string) => vi.waitFor(() => expect(asked).toContain(method), { timeout: 30_000 })

describe("a run stopped while a peer has its task", () => {
  it("has the task on record when the peer was at work", async () => {
    peer = { asks: "never", stops: true }
    const { record, result } = await run(overHttp(), {
      during: async (handle) => {
        await told("GetTask")
        await handle.signal("kill")
      }
    })
    expect(result).toMatchObject({ status: "cancelled" })
    expect(record).toMatchObject({ taskId: "task-1", status: "cancelled" })
    expect(cancelled).toEqual(["task-1"])
  }, 60_000)

  it("has the question on record when the peer was being told to stop", async () => {
    peer = { asks: "at once", stops: "hangs" }
    const { record, result } = await run(overHttp({ requestMs: 3000 }), {
      during: async (handle) => {
        await told("CancelTask")
        await new Promise((resolve) => setTimeout(resolve, 1000))
        await handle.signal("kill")
      }
    })
    expect(result).toMatchObject({ status: "cancelled" })
    expect(record).toMatchObject({ taskId: "task-1", ...withQuestion })
  }, 60_000)
})

describe("an answer a run cannot go on with", () => {
  it("is on record when the task could not be written into the audit", async () => {
    peer = { asks: "at once", stops: true }
    const { record } = await run(overHttp(), { unaudited: true })
    expect(record).toMatchObject({ taskId: "task-1", ...withQuestion })
  }, 60_000)

  it.each([["empty", ""], ["absent", undefined]])("leaves it unknown when the task's id is %s", async (_, id) => {
    given = id === undefined ? {} : { id }
    const { audit, record } = await run()
    expect(record).toMatchObject({ taskId: "-", status: "escalated" })
    expect(noted(audit)).toBeUndefined()
    expect(asked).toEqual(["SendMessage"])
  }, 60_000)
})

const noted = (audit: ReadonlyArray<{ step: string; outcome: string }>) =>
  audit.find((a) => a.step === "peer:stock")?.outcome

describe("the id a peer gives its task", () => {
  it.each([
    ["a UUID", "0b6f3c1e-9f0a-4c55-8d0e-2f1a7b9c4d10"],
    ["a run of ours", `a2a-${"j".repeat(63)}-${"0".repeat(32)}`],
    ["every sign that is taken", "A.b_c:d~e-9/f"],
    ["the name of a resource", "projects/7/tasks/42"],
    ["128 characters", "x".repeat(128)]
  ])("is named in the audit when it looks like one: %s", async (_, id) => {
    given = { id }
    const { audit, record } = await run()
    expect(noted(audit)).toBe(`task ${id}`)
    expect(record).toMatchObject({ taskId: id })
  }, 60_000)

  it.each([
    ["words", "secret-stock-77 is in warehouse 4"],
    ["a line of its own", "task-1\nsecret-stock-77"],
    ["an address with a query", "https://secret-stock-77.test/t?k=1"],
    ["a slash at its start", "/secret-stock-77"],
    ["129 characters", "secret-stock-77".padEnd(129, "x")],
    ["a sign at its start", "-secret-stock-77"]
  ])("is not named otherwise, but kept as it is for the record and the peer: %s", async (_, id) => {
    // Its own word for how it stands is its own text too.
    given = { id, word: "secret-stock-word" }
    const { audit, logged, record } = await run()
    expect(noted(audit)).toBe("task with an id that is not named here (the run's record has it once it has ended)")
    expect(`${JSON.stringify(audit)} ${logged}`).not.toContain("secret-stock")
    expect(record).toMatchObject({ taskId: id, ...withQuestion })
    expect(cancelled).toEqual([id])
  }, 60_000)
})
