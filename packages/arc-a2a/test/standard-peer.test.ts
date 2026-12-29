import { AgentCard, Message, Task } from "@a2a-js/sdk"
import {
  AgentEvent,
  type AgentExecutor,
  DefaultRequestHandler,
  InMemoryTaskStore,
  JsonRpcTransportHandler,
  ServerCallContext
} from "@a2a-js/sdk/server"
import { describe, expect, it } from "vitest"
import { a2aClient, failureKind, isBusy, isRefusal } from "../src/index"

// Our client against an agent that is not ours: the server of the protocol's own SDK, which does what ours leaves out
// (it keeps a request until the task has ended, unless asked not to) and answers as agents elsewhere do.

const CARD = "http://peer.test/.well-known/agent-card.json"

interface Said {
  readonly state: string
  readonly artifacts?: object[]
  readonly message?: string
  /** What the last status holds, when not a text. */
  readonly parts?: object[]
}

/** A peer that answers with a message of these parts, and no task. */
interface Reply {
  readonly reply: object[]
}

const stockCard = AgentCard.fromJSON({
  name: "Stock",
  description: "Says what is in stock",
  version: "1",
  supportedInterfaces: [{ url: "http://peer.test/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
  capabilities: { streaming: false, pushNotifications: false },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "stock", name: "Stock", description: "Says what is in stock", tags: [] }]
})

/** A peer whose task goes through these, each once the one before has resolved. */
const peerThat = (...steps: Array<Said | Reply | Promise<unknown>>) => {
  const executor: AgentExecutor = {
    execute: async (context, bus) => {
      for (const step of steps) {
        if (step instanceof Promise) {
          await step
          continue
        }
        if ("reply" in step) {
          bus.publish(AgentEvent.message(Message.fromJSON({ messageId: "r-1", role: "ROLE_AGENT", parts: step.reply })))
          continue
        }
        const parts = step.parts ?? (step.message ? [{ text: step.message }] : undefined)
        bus.publish(AgentEvent.task(Task.fromJSON({
          id: context.taskId,
          contextId: context.contextId,
          status: {
            state: step.state,
            ...(parts ? { message: Message.toJSON(Message.fromJSON(agentSays(parts))) } : {})
          },
          artifacts: step.artifacts ?? []
        })))
      }
      bus.finished()
    },
    cancelTask: async () => {}
  }
  const rpc = new JsonRpcTransportHandler(new DefaultRequestHandler(stockCard, new InMemoryTaskStore(), executor))
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.method === "GET") return Response.json(AgentCard.toJSON(stockCard))
    const context = new ServerCallContext({ requestedVersion: request.headers.get("a2a-version") ?? "" })
    return Response.json(await rpc.handle(await request.json() as Record<string, unknown>, context))
  }) as typeof fetch
  return a2aClient({ cardUrl: CARD, token: "t", skill: "stock", fetchImpl })
}

const agentSays = (parts: object[]) => ({ messageId: "s", role: "ROLE_AGENT", parts })
const result = (...parts: object[]) => [{ artifactId: "a", parts }]
const ask = { messageId: "m-1", text: "how many?", metadata: {} }

describe("a peer that is not ours", () => {
  it("gives us its task at once, and its answer when it has one", async () => {
    let finish = () => {}
    const working = new Promise<void>((resolve) => finish = resolve)
    const client = await peerThat(
      { state: "TASK_STATE_WORKING" },
      working,
      { state: "TASK_STATE_COMPLETED", artifacts: result({ data: { inStock: 3 } }) }
    )
    // Were we to wait for its end, this would not come back: it ends only after.
    const task = await client.send(ask)
    expect(task.state).toBe("working")
    finish()
    await expect.poll(() => client.get(task.id)).toMatchObject({ state: "completed", output: { inStock: 3 } })
  })

  it.each<[string, Said, object | undefined]>([
    ["text", { state: "TASK_STATE_COMPLETED", artifacts: result({ text: "3 left" }) }, { text: "3 left" }],
    [
      "text in several parts",
      { state: "TASK_STATE_COMPLETED", artifacts: result({ text: "3 left" }, { text: "in Turin" }) },
      { text: "3 left\nin Turin" }
    ],
    ["its last status", { state: "TASK_STATE_COMPLETED", message: "3 left" }, { text: "3 left" }],
    [
      "data, with text beside it",
      {
        state: "TASK_STATE_COMPLETED",
        artifacts: result({ text: "3 left" }, { data: { inStock: 3 } }),
        message: "Done"
      },
      { inStock: 3 }
    ],
    ["nothing", { state: "TASK_STATE_COMPLETED" }, undefined],
    [
      "a list",
      { state: "TASK_STATE_COMPLETED", artifacts: result({ text: "two" }, { data: [1, 2] }, { data: [3] }) },
      { data: [1, 2] }
    ],
    ["a word as data", { state: "TASK_STATE_COMPLETED", artifacts: result({ data: "none" }) }, { data: "none" }],
    ["a number", { state: "TASK_STATE_COMPLETED", artifacts: result({ data: 0 }) }, { data: 0 }],
    ["a no", { state: "TASK_STATE_COMPLETED", artifacts: result({ data: false }) }, { data: false }],
    [
      "an object, before other data",
      { state: "TASK_STATE_COMPLETED", artifacts: result({ data: [1] }, { data: { inStock: 3 } }) },
      { inStock: 3 }
    ],
    [
      "null, which is none",
      { state: "TASK_STATE_COMPLETED", artifacts: result({ data: null }, { text: "3 left" }) },
      { text: "3 left" }
    ],
    ["why it failed, which is no answer", { state: "TASK_STATE_FAILED", message: "no such product" }, undefined]
  ])("answers with %s", async (_, said, output) => {
    const client = await peerThat(said)
    const { id } = await client.send(ask)
    await expect.poll(async () => (await client.get(id)).state).not.toBe("working")
    expect((await client.get(id)).output).toEqual(output)
  })

  it.each<[string, object[], object | undefined]>([
    ["text", [{ text: "3 left" }, { text: "in Turin" }], { text: "3 left\nin Turin" }],
    ["data", [{ data: { inStock: 3 } }], { inStock: 3 }],
    ["data, with text beside it", [{ text: "3 left" }, { data: { inStock: 3 } }], { inStock: 3 }],
    ["a list", [{ data: [3] }], { data: [3] }],
    ["nothing", [], undefined]
  ])("answers at once with a message of %s: a task that is done", async (_, reply, output) => {
    const task = await (await peerThat({ reply })).send(ask)
    expect(task).toMatchObject({ state: "completed", status: "message" })
    expect(task.id).not.toBe("")
    expect(task.output).toEqual(output)
  })

  it.each<[string, object, RegExp]>([
    ["the task it names", { messageId: "r-1", taskId: "t-9" }, /^t-9$/],
    ["its own id", { messageId: "r-1" }, /^r-1$/],
    ["one of our own, when it has neither", {}, /^[0-9a-f-]{36}$/]
  ])("calls a message answer by %s", async (_, ids, expected) => {
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.method === "GET") return Response.json(AgentCard.toJSON(stockCard))
      const { id } = await request.json() as { id: unknown }
      const message = { ...ids, role: "ROLE_AGENT", parts: [{ text: "3 left" }] }
      return Response.json({ jsonrpc: "2.0", id, result: { message } })
    }) as typeof fetch
    const client = await a2aClient({ cardUrl: CARD, token: "t", fetchImpl })
    expect((await client.send(ask)).id).toMatch(expected)
  })

  it.each<[string, Said, object | undefined]>([
    ["in words", { state: "TASK_STATE_INPUT_REQUIRED", message: "Which warehouse?" }, { text: "Which warehouse?" }],
    [
      "as data",
      { state: "TASK_STATE_INPUT_REQUIRED", parts: [{ data: { missing: "warehouse" } }] },
      { missing: "warehouse" }
    ],
    [
      "as a result",
      { state: "TASK_STATE_INPUT_REQUIRED", artifacts: result({ text: "Which warehouse?" }) },
      { text: "Which warehouse?" }
    ],
    ["without saying what", { state: "TASK_STATE_INPUT_REQUIRED" }, undefined]
  ])("says that it asks for input, %s", async (_, said, output) => {
    const client = await peerThat(said)
    const task = await client.send(ask)
    await expect.poll(async () => (await client.get(task.id)).state).toBe("input_required")
    expect((await client.get(task.id)).output).toEqual(output)
  })

  // Auth required: it may go on by itself once someone over there has given the permission.
  it.each(["TASK_STATE_AUTH_REQUIRED", "TASK_STATE_SUBMITTED"])("is still at work when it says %s", async (state) => {
    const client = await peerThat({ state, message: "Sign in there" })
    const task = await client.send(ask)
    expect(task).toMatchObject({ state: "working", status: state })
    expect(task.output).toBeUndefined()
    expect((await client.get(task.id)).state).toBe("working")
  })
})

describe("a task without an id", () => {
  /** A peer that answers every call with a task at work, with these fields and no others that name it. */
  const answering = (fields: object) =>
    a2aClient({
      cardUrl: CARD,
      token: "t",
      fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const request = new Request(input, init)
        if (request.method === "GET") return Response.json(AgentCard.toJSON(stockCard))
        const { id, method } = await request.json() as { id: unknown; method: string }
        const task = { contextId: "secret-context", status: { state: "TASK_STATE_WORKING" }, ...fields }
        return Response.json({ jsonrpc: "2.0", id, result: method === "SendMessage" ? { task } : task })
      }) as typeof fetch
    })

  const without = [["empty", { id: "" }], ["absent", {}]] as const

  it.each(without)("is no answer to a send, as it cannot be read or stopped: %s", async (_, fields) => {
    const failure = await (await answering(fields)).send(ask).then(() => undefined, (e: unknown) => e)
    expect(failureKind(failure)).toBe("it answered with a task that has no id")
    // Whether it acted is not known.
    expect([isRefusal(failure), isBusy(failure)]).toEqual([false, false])
  })

  it.each(without)("is the task asked for when a read or a stop is answered so: %s", async (_, fields) => {
    const client = await answering(fields)
    for (const call of [() => client.get("t-1"), () => client.cancel("t-1")]) {
      expect(await call()).toMatchObject({ id: "t-1", state: "working" })
    }
  })
})
