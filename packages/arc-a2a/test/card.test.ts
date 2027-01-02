// What is read of a card before an agent elsewhere is added, and the client of one that is asked without a token: the
// cards are as a peer may write them, the calls are over real HTTP.
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { a2aClient, readingOf } from "../src/index"

const AT = "https://stock.example.com/a2a/stock/.well-known/agent-card.json"
const card = (over: object = {}) => ({
  name: "Stock",
  description: "Says what is in stock",
  version: "1",
  supportedInterfaces: [{
    url: "https://stock.example.com/a2a/stock",
    protocolBinding: "JSONRPC",
    protocolVersion: "1.0"
  }],
  skills: [{ id: "stock", name: "Stock check", description: "Says how many there are", tags: [] }],
  ...over
})
const read = (value: unknown) => readingOf(typeof value === "string" ? value : JSON.stringify(value), AT)
const speaks = (url: string, protocolBinding = "JSONRPC", protocolVersion = "1.0") => ({
  url,
  protocolBinding,
  protocolVersion
})

describe("what is read of a card", () => {
  it("is its name, what it says it does and its skills", () => {
    expect(read(card())).toEqual({
      ok: true,
      name: "Stock",
      description: "Says what is in stock",
      wantsToken: false,
      skills: [{ id: "stock", name: "Stock check", description: "Says how many there are" }]
    })
  })

  it("says whether it wants a token", () => {
    const schemes = { bearer: { httpAuthSecurityScheme: { scheme: "Bearer" } } }
    const wants = (over: object) => (read(card(over)) as { wantsToken: boolean }).wantsToken
    // As 1.0 writes it, and as the version before did.
    expect(wants({ securitySchemes: schemes, securityRequirements: [{ schemes: { bearer: { list: [] } } }] }))
      .toBe(true)
    expect(wants({ security: [{ bearer: [] }] })).toBe(true)
    // Schemes it knows and does not ask for, or an empty requirement, which lets anyone in.
    expect(wants({ securitySchemes: schemes })).toBe(false)
    expect(wants({ securityRequirements: [{ schemes: { bearer: { list: [] } } }, { schemes: {} }] })).toBe(false)
    expect(wants({ security: [{}] })).toBe(false)
    expect(wants({ securityRequirements: "yes" })).toBe(false)
  })

  it("is shortened: 100 characters of a name, 500 of a description, 50 skills", () => {
    const skills = Array.from({ length: 70 }, (_, i) => ({
      id: `s-${i}`,
      name: "n".repeat(300),
      description: "d".repeat(900)
    }))
    const out = read(card({ name: "N".repeat(1000), description: "D".repeat(1000), skills }))
    if (!out.ok) throw new Error(out.reason)
    expect([out.name.length, out.description.length, out.skills.length]).toEqual([100, 500, 50])
    expect([out.skills[0]!.name.length, out.skills[0]!.description.length]).toEqual([100, 500])
    // Never half of a character that takes two.
    const halves = read(card({ name: `${"x".repeat(99)}😀` }))
    expect(halves.ok && halves.name).toBe("x".repeat(99))
  })

  it("leaves out a skill that cannot be asked for, and one said twice", () => {
    const out = read(card({
      skills: [
        null,
        7,
        { name: "no id" },
        { id: "", name: "empty id" },
        { id: "x".repeat(501), name: "too long to name" },
        { id: "stock" },
        { id: "stock", name: "again" },
        { id: "__proto__", name: 4, description: { a: 1 } }
      ]
    }))
    expect(out.ok && out.skills).toEqual([
      { id: "stock", name: "stock", description: "" },
      { id: "__proto__", name: "__proto__", description: "" }
    ])
  })

  it.each([
    ["is not JSON", "<html>"],
    ["is no object", "null"],
    ["is a list", "[]"],
    ["has no name", card({ name: undefined })],
    ["has a name that is no text", card({ name: { a: 1 } })],
    ["has no skills", card({ skills: undefined })],
    ["has skills that are no list", card({ skills: "stock" })],
    ["is nested without end", "[".repeat(100_000)]
  ])("is not a card when it %s", (_, value) => {
    expect(read(value)).toEqual({ ok: false, reason: "not_a_card" })
  })

  it.each([
    ["no interface", []],
    ["only another binding", [speaks("https://stock.example.com/x", "GRPC")]],
    ["only an older version", [speaks("https://stock.example.com/x", "JSONRPC", "0.3")]],
    ["what is no interface", [null, "JSONRPC"]]
  ])("is not spoken with %s", (_, supportedInterfaces) => {
    expect(read(card({ supportedInterfaces }))).toEqual({ ok: false, reason: "not_spoken" })
  })

  it.each([
    ["another host", "https://elsewhere.example.com/a2a/stock"],
    ["another port", "https://stock.example.com:8443/a2a/stock"],
    ["plain http", "http://stock.example.com/a2a/stock"],
    ["no address", "stock"],
    ["a name and a password", "https://a:b@stock.example.com/a2a/stock"]
  ])("is not followed to %s", (_, url) => {
    expect(read(card({ supportedInterfaces: [speaks(url)] }))).toEqual({ ok: false, reason: "another_host" })
  })

  it("is judged by the interface the client would call", () => {
    const own = speaks("https://stock.example.com/a2a/stock")
    const other = speaks("https://elsewhere.example.com/a2a/stock")
    expect(read(card({ supportedInterfaces: [other, own] })).ok).toBe(true)
    expect(read(card({ supportedInterfaces: [own, other] }))).toEqual({ ok: false, reason: "another_host" })
    // An older one elsewhere is not called.
    expect(read(card({ supportedInterfaces: [own, speaks(other.url, "JSONRPC", "0.3")] })).ok).toBe(true)
  })
})

describe("a peer that is asked without a token", () => {
  /** What each request said of who asks. */
  const authorization: Array<string | undefined> = []
  let url = ""
  const server = createServer((request, response) => {
    authorization.push(request.headers.authorization)
    response.setHeader("content-type", "application/json")
    if (request.method === "GET") {
      return response.end(JSON.stringify(card({ supportedInterfaces: [speaks(url)] })))
    }
    let body = ""
    request.on("data", (d) => (body += d))
    request.on("end", () => {
      const { id } = JSON.parse(body) as { id: unknown }
      response.end(JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { task: { id: "t-1", contextId: "c", status: { state: "TASK_STATE_WORKING" } } }
      }))
    })
  })
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
  })
  afterAll(() => {
    server.closeAllConnections()
    server.close()
  })
  beforeEach(() => void authorization.splice(0))

  const ask = async (token?: string) => {
    const client = await a2aClient({ cardUrl: `${url}card.json`, ...(token === undefined ? {} : { token }) })
    return client.send({ messageId: "m-1", text: "how many?", metadata: {} })
  }

  it("is sent no Authorization header, not for its card and not with a task", async () => {
    expect(await ask()).toMatchObject({ id: "t-1", state: "working" })
    expect(authorization).toEqual([undefined, undefined])
  })

  it("is sent the token it was given otherwise", async () => {
    await ask("secret-token")
    expect(authorization).toEqual(["Bearer secret-token", "Bearer secret-token"])
  })
})

// A card may list other transports first. Only JSON-RPC goes through the fetch the caller gives, which is where a
// caller keeps a request to the card's origin and to where it may go: nothing may be sent by another one.
describe("a card that offers another transport than JSON-RPC", () => {
  const reached: string[] = []
  const elsewhere = createServer((request, response) => {
    reached.push(`${request.method} ${request.url}`)
    response.end("{}")
  })
  let other = ""
  beforeAll(async () => {
    await new Promise<void>((resolve) => elsewhere.listen(0, "127.0.0.1", resolve))
    other = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/inside`
  })
  afterAll(() => {
    elsewhere.closeAllConnections()
    elsewhere.close()
  })
  beforeEach(() => void reached.splice(0))

  /** A peer behind a fetch of the caller's own: what it is asked for is all that a caller lets out. */
  const peer = (interfaces: object[]) => {
    const asked: string[] = []
    const fetchImpl = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const request = new Request(input, init)
      asked.push(`${request.method} ${request.url}`)
      if (request.method === "GET") return Response.json(card({ supportedInterfaces: interfaces }))
      const { id } = await request.json() as { id: unknown }
      const task = { id: "t-1", contextId: "c", status: { state: "TASK_STATE_WORKING" } }
      return Response.json({ jsonrpc: "2.0", id, result: { task } })
    }) as typeof fetch
    return { asked, client: () => a2aClient({ cardUrl: AT, token: "secret-token", fetchImpl }) }
  }

  it.each(["HTTP+JSON", "GRPC"])("is not followed to %s", async (binding) => {
    const { asked, client } = peer([speaks(other, binding)])
    const sent = client().then((c) => c.send({ messageId: "m-1", text: "how many?", metadata: {} }))
    await expect(sent).rejects.toThrow("offers no interface that is spoken here")
    expect(asked).toEqual([`GET ${AT}`])
    expect(reached).toEqual([])
  })

  it("is asked by JSON-RPC where it offers that too, whatever it lists first", async () => {
    const own = "https://stock.example.com/a2a/stock"
    const { asked, client } = peer([speaks(other, "HTTP+JSON"), speaks(own)])
    const c = await client()
    expect(await c.send({ messageId: "m-1", text: "how many?", metadata: {} })).toMatchObject({ id: "t-1" })
    expect(asked).toEqual([`GET ${AT}`, `POST ${own}`])
    expect(reached).toEqual([])
  })
})
