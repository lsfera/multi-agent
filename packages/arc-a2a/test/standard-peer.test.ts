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
import { a2aClient } from "../src/index"

// Our client against an agent that is not ours: the server of the protocol's own SDK, which does what ours leaves out
// (it keeps a request until the task has ended, unless asked not to) and answers as agents elsewhere do.

const CARD = "http://peer.test/.well-known/agent-card.json"

interface Said {
  readonly state: string
  readonly artifacts?: object[]
  readonly message?: string
}

/** A peer whose task goes through these, each once the one before has resolved. */
const peerThat = (...steps: Array<Said | Promise<unknown>>) => {
  const executor: AgentExecutor = {
    execute: async (context, bus) => {
      for (const step of steps) {
        if (step instanceof Promise) {
          await step
          continue
        }
        bus.publish(AgentEvent.task(Task.fromJSON({
          id: context.taskId,
          contextId: context.contextId,
          status: {
            state: step.state,
            ...(step.message
              ? { message: Message.toJSON(Message.fromJSON(agentSays(step.message))) }
              : {})
          },
          artifacts: step.artifacts ?? []
        })))
      }
      bus.finished()
    },
    cancelTask: async () => {}
  }
  const card = AgentCard.fromJSON({
    name: "Stock",
    description: "Says what is in stock",
    version: "1",
    supportedInterfaces: [{ url: "http://peer.test/", protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "stock", name: "Stock", description: "Says what is in stock", tags: [] }]
  })
  const rpc = new JsonRpcTransportHandler(new DefaultRequestHandler(card, new InMemoryTaskStore(), executor))
  const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const request = new Request(input, init)
    if (request.method === "GET") return Response.json(AgentCard.toJSON(card))
    const context = new ServerCallContext({ requestedVersion: request.headers.get("a2a-version") ?? "" })
    return Response.json(await rpc.handle(await request.json() as Record<string, unknown>, context))
  }) as typeof fetch
  return a2aClient({ cardUrl: CARD, token: "t", skill: "stock", fetchImpl })
}

const agentSays = (text: string) => ({ messageId: "s", role: "ROLE_AGENT", parts: [{ text }] })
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
    ["why it failed, which is no answer", { state: "TASK_STATE_FAILED", message: "no such product" }, undefined]
  ])("answers with %s", async (_, said, output) => {
    const client = await peerThat(said)
    const { id } = await client.send(ask)
    await expect.poll(async () => (await client.get(id)).state).not.toBe("working")
    expect((await client.get(id)).output).toEqual(output)
  })
})
