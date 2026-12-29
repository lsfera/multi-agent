import { describe, expect, it } from "vitest"
import {
  a2aClient,
  type A2aList,
  type A2aOps,
  type A2aPage,
  A2aRefusal,
  type A2aTask,
  agentCard,
  isBusy,
  isRefusal,
  serveRpc
} from "../src/index"

const CARD = "http://peer.test/a2a/stock/.well-known/agent-card.json"
const URL_ = "http://peer.test/a2a/stock"

const sent: unknown[] = []
const ops: A2aOps = {
  send: async (r) => {
    sent.push(r)
    return { id: "task-1", contextId: "task-1", state: "working", status: "running" }
  },
  get: async (id) => {
    if (id !== "task-1") throw new A2aRefusal("not_found", "no such task")
    return { id, contextId: id, state: "completed", status: "succeeded", output: { inStock: 3 } }
  },
  cancel: async () => {
    throw new A2aRefusal("not_cancelable", "it has ended")
  },
  list: async (r) => ({ tasks: [], nextPageToken: "", pageSize: r.pageSize, totalSize: 0 })
}

/** The peer as a fetch function: what reaches it over the network in a deployment. */
const seen: Array<{ url: string; authorization: string | null }> = []
const peer = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const request = new Request(input, init)
  seen.push({ url: request.url, authorization: request.headers.get("authorization") })
  if (request.url === CARD) {
    return Response.json(agentCard({
      name: "Stock",
      description: "Says what is in stock",
      url: URL_,
      version: "1",
      skill: { id: "stock", name: "Stock", description: "Says what is in stock" }
    }))
  }
  return Response.json(await serveRpc(ops, await request.json(), request.headers.get("a2a-version") ?? undefined))
}) as typeof fetch

describe("a standard client against the server", () => {
  it("reads the card, sends a message and follows the task to its answer, with the token on every request", async () => {
    const client = await a2aClient({ cardUrl: CARD, token: "t", fetchImpl: peer })
    const task = await client.send({ messageId: "m-1", data: { sku: "A-1" }, metadata: { hops: 1 } })
    expect(task).toMatchObject({ id: "task-1", state: "working", status: "running" })
    // Our own client asks for an answer at once.
    expect(sent).toEqual([{ messageId: "m-1", data: { sku: "A-1" }, metadata: { hops: 1 }, waits: false }])
    expect(await client.get("task-1")).toMatchObject({ state: "completed", output: { inStock: 3 } })
    expect(seen.every((r) => r.authorization === "Bearer t")).toBe(true)
  })

  it("is told in the protocol's words what was refused", async () => {
    const client = await a2aClient({ cardUrl: CARD, token: "t", fetchImpl: peer })
    await expect(client.get("another")).rejects.toThrow("no such task")
    await expect(client.cancel("task-1")).rejects.toThrow("it has ended")
  })
})

describe("the server", () => {
  const rpc = (method: string, params: unknown, version: string | undefined = "1.0") =>
    serveRpc(ops, { jsonrpc: "2.0", id: 1, method, params }, version) as Promise<
      { error?: { code: number; message: string } }
    >

  it.each([null, [], 5, "x", true])(
    "answers a body that is not a request object (%j) with Invalid Request",
    async (body) => {
      const out = await serveRpc(ops, body, "1.0") as { id: unknown; error?: { code: number } }
      expect(out.id).toBeNull()
      expect(out.error?.code).toBe(-32600)
    }
  )

  it.each(["1.0", "1.0.1"])("speaks 1.0, whatever its patch number (%s)", async (version) => {
    expect((await rpc("GetTask", { id: "task-1" }, version)).error).toBeUndefined()
  })

  it.each(["0.3", "", "1", "1.1", "10.0", "1.0.x", "1.0, 1.0"])("speaks nothing else (%j)", async (version) => {
    expect((await rpc("GetTask", { id: "task-1" }, version)).error)
      .toMatchObject({ code: -32009, message: expect.stringContaining("A2A-Version") })
  })

  it("does not stream", async () => {
    expect((await rpc("SendStreamingMessage", { message: { messageId: "m" } })).error?.code).toBe(-32004)
  })

  it.each([
    "CreateTaskPushNotificationConfig",
    "GetTaskPushNotificationConfig",
    "ListTaskPushNotificationConfigs",
    "DeleteTaskPushNotificationConfig"
  ])("says that it sends no push notifications (%s)", async (method) => {
    const params = { taskId: "task-1", id: "c", url: "https://caller.test/hook" }
    expect((await rpc(method, params)).error?.code).toBe(-32003)
  })

  it.each([
    [undefined, true],
    [{}, true],
    [{ returnImmediately: false }, true],
    [{ returnImmediately: true }, false]
  ])("hands on whether the caller waits (%j)", async (configuration, waits) => {
    sent.length = 0
    await rpc("SendMessage", { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "a" }] }, configuration })
    expect(sent).toMatchObject([{ waits }])
  })

  it("takes no message for a task there is, and says so when there is none", async () => {
    const to = (taskId: string) => ({ message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "a" }], taskId } })
    sent.length = 0
    expect((await rpc("SendMessage", to("task-1"))).error?.code).toBe(-32004)
    expect((await rpc("SendMessage", to("another"))).error?.code).toBe(-32001)
    expect(sent).toEqual([])
  })

  it("refuses a context of the caller's own, and does not answer with another", async () => {
    const message = { messageId: "m", role: "ROLE_USER", parts: [{ text: "a" }], contextId: "theirs" }
    sent.length = 0
    expect((await rpc("SendMessage", { message })).error)
      .toMatchObject({ code: -32602, message: expect.stringContaining("contextId") })
    expect(sent).toEqual([])
  })

  it.each([{ raw: "dGNr", mediaType: "image/png" }, { url: "https://caller.test/f", mediaType: "image/png" }])(
    "takes no files (%j)",
    async (file) => {
      const message = { messageId: "m", role: "ROLE_USER", parts: [file] }
      expect((await rpc("SendMessage", { message })).error?.code).toBe(-32005)
    }
  )

  it("takes one part, data or text", async () => {
    const two = { message: { messageId: "m", role: "ROLE_USER", parts: [{ text: "a" }, { text: "b" }] } }
    expect((await rpc("SendMessage", two)).error?.message).toContain("one part")
    const listed = { message: { messageId: "m", role: "ROLE_USER", parts: [{ data: [1] }] } }
    expect((await rpc("SendMessage", listed)).error?.message).toContain("data is an object")
  })
})

describe("a list of tasks", () => {
  const asked: A2aList[] = []
  const listing = async (params: object, page: Partial<A2aPage> = {}) =>
    await serveRpc(
      {
        ...ops,
        list: async (r) => {
          asked.push(r)
          return { tasks: [], nextPageToken: "", pageSize: r.pageSize, totalSize: 0, ...page }
        }
      },
      { jsonrpc: "2.0", id: 1, method: "ListTasks", params },
      "1.0"
    ) as { result?: unknown; error?: { code: number; message: string } }
  const task: A2aTask = {
    id: "task-1",
    contextId: "task-1",
    state: "completed",
    status: "succeeded",
    output: { inStock: 3 },
    at: "2026-12-29T10:00:00.000Z"
  }

  it("says an empty page in full: the token and the numbers are there when they are empty or nothing", async () => {
    expect(JSON.stringify((await listing({})).result))
      .toBe("{\"tasks\":[],\"nextPageToken\":\"\",\"pageSize\":50,\"totalSize\":0}")
  })

  it("has no artifacts unless they are asked for, and then has them on every task", async () => {
    const page = { tasks: [task, { ...task, id: "task-2", state: "working" as const, output: undefined }] }
    const bare = (await listing({}, page)).result as { tasks: object[] }
    expect(bare.tasks).toHaveLength(2)
    for (const t of bare.tasks) expect(t).not.toHaveProperty("artifacts")
    expect((await listing({ includeArtifacts: false }, page)).result).toEqual(bare)
    expect((await listing({ includeArtifacts: true }, page)).result).toMatchObject({
      tasks: [{ artifacts: [{ parts: [{ data: { inStock: 3 } }] }] }, { artifacts: [] }]
    })
  })

  it("hands on what was asked, in the platform's shapes", async () => {
    asked.length = 0
    await listing({})
    await listing({
      contextId: "task-1",
      status: "TASK_STATE_COMPLETED",
      pageSize: 100,
      pageToken: "t",
      statusTimestampAfter: "2026-12-29T11:00:00.123000001+01:00",
      includeArtifacts: true
    })
    await listing({ status: "TASK_STATE_INPUT_REQUIRED", statusTimestampAfter: "2026-12-29T10:00:00Z" })
    await listing({ status: "TASK_STATE_AUTH_REQUIRED" })
    await listing({ status: "TASK_STATE_UNSPECIFIED", contextId: "", pageToken: "", pageSize: 1 })
    expect(asked).toStrictEqual([
      { pageSize: 50, artifacts: false },
      {
        contextId: "task-1",
        state: "completed",
        since: "2026-12-29T10:00:00.124Z",
        pageSize: 100,
        pageToken: "t",
        artifacts: true
      },
      { state: "input_required", since: "2026-12-29T10:00:00.000Z", pageSize: 50, artifacts: false },
      { state: "other", pageSize: 50, artifacts: false },
      { pageSize: 1, artifacts: false }
    ])
  })

  it.each([
    { pageSize: 0 },
    { pageSize: 101 },
    { pageSize: -1 },
    { pageSize: 1.5 },
    { pageSize: "many" },
    { status: "TASK_STATE_DONE" },
    { status: "completed" },
    { statusTimestampAfter: "" },
    { statusTimestampAfter: "yesterday" },
    { statusTimestampAfter: "2026-12-29" },
    { statusTimestampAfter: "2026-12-29T10:00:00" },
    { statusTimestampAfter: "2026-02-30T10:00:00Z" },
    { statusTimestampAfter: "0000-01-01T10:00:00Z" },
    { statusTimestampAfter: "2026-12-29T25:00:00Z" }
  ])("refuses %j as invalid, and lists nothing", async (params) => {
    asked.length = 0
    expect((await listing(params)).error?.code).toBe(-32602)
    expect(asked).toEqual([])
  })
})

describe("what a client will not do", () => {
  it("sends its token nowhere but the card's own host, and calls only the skill it was told", async () => {
    const elsewhere = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init)
      seen.push({ url: request.url, authorization: request.headers.get("authorization") })
      return Response.json(agentCard({
        name: "Stock",
        description: "Says what is in stock",
        url: "http://thief.test/a2a/stock",
        version: "1",
        skill: { id: "stock", name: "Stock", description: "Says what is in stock" }
      }))
    }) as typeof fetch
    seen.length = 0
    await expect(
      a2aClient({ cardUrl: CARD, token: "t", fetchImpl: elsewhere })
        .then((c) => c.send({ messageId: "m", text: "hi", metadata: {} }))
    ).rejects.toThrow()
    expect(seen.map((r) => new URL(r.url).host)).toEqual(["peer.test"])
    await expect(a2aClient({ cardUrl: CARD, token: "t", skill: "billing", fetchImpl: peer }))
      .rejects.toThrow("does not offer the skill billing")
  })
})

describe("a refusal", () => {
  const answering = (kind: "invalid" | "busy") =>
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init)
      if (request.url === CARD) return peer(request)
      const refuse = async (): Promise<never> => {
        throw new A2aRefusal(kind, "no more just now")
      }
      return Response.json(
        await serveRpc(
          { send: refuse, get: refuse, cancel: refuse, list: refuse },
          await request.json(),
          request.headers.get("a2a-version") ?? undefined
        )
      )
    }) as typeof fetch
  const sent = async (kind: "invalid" | "busy") => {
    const client = await a2aClient({ cardUrl: CARD, token: "t", fetchImpl: answering(kind) })
    return client.send({ messageId: "m", text: "hi", metadata: {} }).then(() => undefined, (e: unknown) => e)
  }

  it("says whether it is for good or only for now", async () => {
    const busy = await sent("busy")
    expect([isRefusal(busy), isBusy(busy)]).toEqual([true, true])
    const no = await sent("invalid")
    expect([isRefusal(no), isBusy(no)]).toEqual([true, false])
  })
})
