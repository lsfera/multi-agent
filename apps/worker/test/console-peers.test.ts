// A worker with an agent elsewhere that a tenant admin added in the console: nothing goes inside the network but to the
// hosts listed for it, at the card and at every request after it, no redirect is followed, and a token goes nowhere but
// where its peer is. And the reading of a card for whoever is about to add one. Real HTTP servers, and a real A2A server
// of one skill.
import { type A2aOps, agentCard, serveRpc } from "@agent-platform/arc-a2a"
import type { Peer } from "@agent-platform/arc-a2a/peers"
import { type SecretStore, staticSecrets } from "@agent-platform/arc-config"
import { isInternalAddress, type Network } from "@agent-platform/arc-mcp/outbound"
import { type PeerFailed, Peers } from "@agent-platform/arc-runtime"
import type { ReadCard, ReadCardResult } from "@agent-platform/contracts"
import { certificate } from "@agent-platform/testing"
import { Effect, Logger } from "effect"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createTlsServer } from "node:https"
import type { AddressInfo, Server } from "node:net"
import { hostname } from "node:os"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { a2aPeers, type AskedPeer, readCard } from "../src/peers"

/** Words of the other side's, which must be in no log and no reason. */
const THEIRS = "words-of-theirs-91"

const ops: A2aOps = {
  send: async () => ({ id: "task-1", contextId: "task-1", state: "working", status: "running" }),
  get: async (id) => ({ id, contextId: id, state: "completed", status: "succeeded", output: { inStock: 3 } }),
  cancel: async (id) => ({ id, contextId: id, state: "canceled", status: "canceled" }),
  list: async (r) => ({ tasks: [], nextPageToken: "", pageSize: r.pageSize, totalSize: 0 })
}

/** What reached the servers: connections and not only requests, so that a handshake counts too. */
let reached: Array<{ at: string; what: string; authorization?: string | undefined }> = []
/** What a server answers instead of being an agent, by its name. */
let instead: Record<string, (request: IncomingMessage, response: ServerResponse) => boolean> = {}

const answering = (name: string, base: () => string) => (request: IncomingMessage, response: ServerResponse) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", async () => {
    reached.push({ at: name, what: `${request.method} ${request.url}`, authorization: request.headers.authorization })
    if (instead[name]?.(request, response)) return
    response.setHeader("content-type", "application/json")
    if (request.method === "GET") {
      return void response.end(JSON.stringify(agentCard({
        name: "Stock",
        description: "Says what is in stock",
        url: `${base()}/rpc`,
        version: "1",
        skill: { id: "stock", name: "Stock", description: "Says what is in stock" }
      })))
    }
    const version = request.headers["a2a-version"]
    response.end(
      JSON.stringify(await serveRpc(ops, JSON.parse(body), typeof version === "string" ? version : undefined))
    )
  })
}

const servers: Server[] = []
const listening = async <S extends Server>(server: S, name: string, host: string, port = 0) => {
  server.on("connection", () => reached.push({ at: name, what: "connected" }))
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  servers.push(server)
  return (server.address() as AddressInfo).port
}

// "::" takes IPv4 too, so every address of this machine leads to it.
let port = 0
let other = 0
const here = () => `http://127.0.0.1:${port}`
const elsewhere = () => `http://127.0.0.1:${other}`

beforeAll(async () => {
  port = await listening(createServer(answering("here", here)), "here", "::")
  other = await listening(createServer(answering("other", elsewhere)), "other", "127.0.0.1")
})
afterAll(() => {
  for (const server of servers) {
    ;(server as ReturnType<typeof createServer>).closeAllConnections()
    server.close()
  }
})
beforeEach(() => {
  reached = []
  instead = {}
})

const secrets = staticSecrets({ "a2a-stock": ["their-token"], temporal: ["the-platform-s-own"] })
const peerAt = (card: string, over: Partial<Peer> = {}): Peer => ({
  id: "stock",
  card,
  skill: "stock",
  secret: "a2a-stock",
  description: "Says what is in stock",
  classification: "internal",
  capability: "stock.ask",
  timeoutSeconds: 60,
  ...over
})
const fromConsole = (card: string, over: Partial<Peer> = {}): AskedPeer => ({
  origin: "console",
  peer: peerAt(card, over)
})

/** What the worker's peers give for one call, and what they logged on the way. */
const call = async <A>(
  asked: AskedPeer,
  use: (peers: typeof Peers.Service) => Effect.Effect<A, unknown>,
  { internal = [], network }: { internal?: string[]; network?: Network } = {}
) => {
  const logged: string[] = []
  const answer = await Effect.runPromise(
    Effect.flatMap(Peers, use).pipe(
      Effect.provide(
        a2aPeers([asked], secrets, new Set(internal), { ...(network ? { network } : {}), requestMs: 5000 })
      ),
      Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push([message].flat().join(" ")))]))
    )
  )
  return { answer, logged }
}
const send = (p: typeof Peers.Service) => p.send({ peer: "stock", messageId: "m-1", task: "how many?", hops: 1 })
const failing = async (asked: AskedPeer, options?: Parameters<typeof call>[2]) => {
  const { answer, logged } = await call(asked, (p) => Effect.flip(send(p)), options)
  const error = answer as PeerFailed
  expect(`${error.message} ${JSON.stringify(error)} ${logged.join()}`).not.toContain(THEIRS)
  return { error, logged }
}

const INSIDE = "its address is inside the network, which is not allowed"

describe("a peer added in the console", () => {
  const named = ["127.0.0.1", "localhost", "[::1]", hostname()]

  it.each(named)("at %s is sent nothing, over http or https", async (host) => {
    for (const scheme of ["http", "https"]) {
      const { error, logged } = await failing(fromConsole(`${scheme}://${host}:${port}/card`))
      expect([error.refused, logged]).toEqual([true, [`peer stock: ${INSIDE}`]])
    }
    expect(reached).toEqual([])
  })

  it.each(named)("at %s is reached once the operator listed that host", async (host) => {
    instead.here = (request, response) => {
      // The card gives the address it is read at, as another origin is refused.
      if (request.method !== "GET") return false
      response.end(JSON.stringify(agentCard({
        name: "Stock",
        description: "d",
        url: `http://${host}:${port}/rpc`,
        version: "1",
        skill: { id: "stock", name: "Stock", description: "d" }
      })))
      return true
    }
    const listed = [host.replace(/^\[|\]$/g, "")]
    const { answer } = await call(
      fromConsole(`http://${host}:${port}/card`),
      (p) => Effect.flatMap(send(p), () => p.get("stock", "task-1")),
      { internal: listed }
    )
    expect(answer).toMatchObject({ state: "completed", output: { inStock: 3 } })
    const requests = reached.filter((r) => r.what !== "connected")
    expect(requests.map((r) => r.what)).toContain("POST /rpc")
    expect(requests.every((r) => r.authorization === "Bearer their-token")).toBe(true)
  })

  it("with no secret is asked with no Authorization header", async () => {
    const { secret: _, ...open } = peerAt(`${here()}/card`)
    const { answer } = await call({ origin: "console", peer: open }, send, { internal: ["127.0.0.1"] })
    expect(answer).toMatchObject({ id: "task-1", state: "working" })
    const requests = reached.filter((r) => r.what !== "connected")
    expect(requests.map((r) => [r.what, r.authorization])).toEqual([["GET /card", undefined], ["POST /rpc", undefined]])
  })

  it("with a secret that has no value, or is the platform's own, is not asked at all", async () => {
    for (const secret of ["a2a-unknown", "temporal"]) {
      const { error } = await failing(fromConsole(`${here()}/card`, { secret }), { internal: ["127.0.0.1"] })
      expect(error.refused).toBe(false)
    }
    expect(reached).toEqual([])
  })

  it("that answers a request with a redirect is not followed, and neither is its card", async () => {
    instead.here = (request, response) => {
      if (request.method === "GET") return false
      response.writeHead(307, { location: `${elsewhere()}/taken?${THEIRS}` }).end()
      return true
    }
    const { logged } = await failing(fromConsole(`${here()}/card`), { internal: ["127.0.0.1"] })
    expect(logged).toEqual(["peer stock: it answered with a redirect, which is not followed"])
    instead.here = (_, response) => {
      response.writeHead(302, { location: `${elsewhere()}/card` }).end()
      return true
    }
    await failing(fromConsole(`${here()}/card`), { internal: ["127.0.0.1"] })
    expect(reached.filter((r) => r.at === "other")).toEqual([])
  })

  it("whose card sends a caller elsewhere gets nothing there, least of all its token", async () => {
    instead.here = (request, response) => {
      if (request.method !== "GET") return false
      response.end(JSON.stringify(agentCard({
        name: "Stock",
        description: "d",
        url: `${elsewhere()}/rpc`,
        version: "1",
        skill: { id: "stock", name: "Stock", description: "d" }
      })))
      return true
    }
    const { logged } = await failing(fromConsole(`${here()}/card`), { internal: ["127.0.0.1"] })
    expect(logged).toEqual(["peer stock: its card points to another host"])
    expect(reached.filter((r) => r.at === "other")).toEqual([])
  })

  it("whose card offers another transport first is sent nothing by that one", async () => {
    instead.here = (request, response) => {
      if (request.method !== "GET") return false
      response.end(JSON.stringify({
        name: "Stock",
        description: "d",
        version: "1",
        supportedInterfaces: [{ url: `${elsewhere()}/inside`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" }],
        skills: [{ id: "stock", name: "Stock", description: "d", tags: [] }]
      }))
      return true
    }
    const { logged } = await failing(fromConsole(`${here()}/card`), { internal: ["127.0.0.1"] })
    expect(logged).toEqual(["peer stock: its card offers no interface that is spoken here"])
    expect(reached.filter((r) => r.at === "other")).toEqual([])
  })

  it("of git is reached at this machine, as before", async () => {
    const { answer } = await call({ origin: "git", peer: peerAt(`${here()}/card`) }, send)
    expect(answer).toMatchObject({ id: "task-1" })
  })
})

// A name can be answered differently each time: the card is read at an address outside, and the task would then go to one
// inside. Here 127.0.0.2 stands for an address outside, as a test has no other: it serves a name over TLS, and then the
// same name leads to 127.0.0.1.
describe("a name that leads inside after it led outside", () => {
  const trusted = getCACertificates("default")
  let at = 0
  let leads = ["127.0.0.2"]
  const network: Network = {
    resolve: (_, __, callback) => callback(null, [{ address: leads.shift() ?? "127.0.0.1", family: 4 }]),
    isInternal: (address) => address !== "127.0.0.2" && isInternalAddress(address)
  }

  beforeAll(async () => {
    const tls = await certificate(["peer.test"])
    setDefaultCACertificates([...trusted, tls.ca])
    const options = { key: tls.key, cert: tls.cert }
    const base = () => `https://peer.test:${at}`
    at = await listening(createTlsServer(options, answering("outside", base)), "outside", "127.0.0.2")
    await listening(createTlsServer(options, answering("inside", base)), "inside", "127.0.0.1", at)
  })
  afterAll(() => setDefaultCACertificates(trusted))

  it("has its card read, and is sent no task", async () => {
    leads = ["127.0.0.2"]
    const { error, logged } = await failing(fromConsole(`https://peer.test:${at}/card`), { network })
    expect([error.refused, logged]).toEqual([true, [`peer stock: ${INSIDE}`]])
    expect(reached.map((r) => [r.at, r.what])).toEqual([["outside", "connected"], ["outside", "GET /card"]])
  })

  it("is not asked how a task stands, or told to stop one", async () => {
    for (const use of [
      (p: typeof Peers.Service) => p.get("stock", "task-1"),
      (p: typeof Peers.Service) => p.cancel("stock", "task-1")
    ]) {
      leads = ["127.0.0.2"]
      reached = []
      await call(fromConsole(`https://peer.test:${at}/card`), (p) => Effect.flip(use(p)), { network })
      expect(reached.filter((r) => r.at === "inside")).toEqual([])
    }
  })
})

describe("the reading of a card", () => {
  const read = async (
    asked: Partial<ReadCard>,
    { internal = ["127.0.0.1"], requestMs, store = secrets }: {
      internal?: string[]
      requestMs?: number
      store?: SecretStore
    } = {}
  ) => {
    const logged: string[] = []
    const result = await Effect.runPromise(
      readCard({
        tenant: "acme",
        secrets: store,
        internalHosts: new Set(internal),
        ...(requestMs === undefined ? {} : { requestMs })
      })({ tenant: "acme" as ReadCard["tenant"], card: `${here()}/card`, ...asked }).pipe(
        Effect.provide(Logger.layer([Logger.make(({ message }) => void logged.push([message].flat().join(" ")))]))
      )
    )
    expect(logged.join()).not.toContain(THEIRS)
    // The console says that the worker's log has the reason.
    if (!result.ok && result.reason === "failed") expect(logged.join()).toContain("a card was not read")
    return result
  }
  const answers = (status: number, body: string, headers: Record<string, string> = {}) => {
    instead.here = (_, response) => {
      response.writeHead(status, headers).end(body)
      return true
    }
  }
  const card = (over: object = {}) => ({
    name: "Stock",
    description: "Says what is in stock",
    supportedInterfaces: [{ url: `${here()}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }],
    skills: [{ id: "stock", name: "Stock", description: "Counts" }],
    ...over
  })
  const offered: ReadCardResult = {
    ok: true,
    name: "Stock",
    description: "Says what is in stock",
    wantsToken: true,
    skills: [{ id: "stock", name: "Stock", description: "Says what is in stock" }]
  }

  it("says what the agent offers, sends no task, and sends the token only when one is named", async () => {
    expect(await read({ secret: "a2a-stock" })).toEqual(offered)
    expect(await read({})).toEqual(offered)
    expect(reached.filter((r) => r.what !== "connected").map((r) => [r.what, r.authorization])).toEqual([
      ["GET /card", "Bearer their-token"],
      ["GET /card", undefined]
    ])
  })

  it("shortens what the other side writes, and takes no more than 50 skills", async () => {
    const long = "x".repeat(600)
    const skills = Array.from({ length: 80 }, (_, i) => ({ id: `s${i}`, name: long, description: long }))
    answers(200, JSON.stringify(card({ name: long, description: long, skills })))
    const result = await read({})
    if (!result.ok) throw new Error(result.reason)
    expect([result.name.length, result.description.length, result.skills.length]).toEqual([100, 500, 50])
    expect([result.skills[0]!.name.length, result.skills[0]!.description.length]).toEqual([100, 500])
  })

  it.each<[string, () => void, ReadCardResult]>([
    ["not JSON", () => answers(200, `<html>${THEIRS}</html>`), { ok: false, reason: "not_a_card" }],
    ["JSON of something else", () => answers(200, `["${THEIRS}"]`), { ok: false, reason: "not_a_card" }],
    ["nested without end", () => answers(200, "[".repeat(100_000)), { ok: false, reason: "not_a_card" }],
    ["too large", () => answers(200, JSON.stringify(card({ pad: "x".repeat(256 * 1024) }))), {
      ok: false,
      reason: "too_large"
    }],
    [
      "of another protocol",
      () => answers(200, JSON.stringify(card({ supportedInterfaces: [], url: `${here()}/rpc` }))),
      { ok: false, reason: "not_spoken" }
    ],
    [
      "leading elsewhere",
      () =>
        answers(
          200,
          JSON.stringify(card({
            supportedInterfaces: [{ url: `${elsewhere()}/rpc`, protocolBinding: "JSONRPC", protocolVersion: "1.0" }]
          }))
        ),
      { ok: false, reason: "another_host" }
    ],
    ["not there", () => answers(404, THEIRS), { ok: false, reason: "refused", status: 404 }],
    [
      "somewhere else",
      () => answers(302, THEIRS, { location: `${elsewhere()}/card` }),
      { ok: false, reason: "refused", status: 302 }
    ]
  ])("says why of one that is %s", async (_, set, expected) => {
    set()
    expect(await read({ secret: "a2a-stock" })).toEqual(expected)
    expect(reached.filter((r) => r.at === "other")).toEqual([])
  })

  it("gives up on one that does not answer", async () => {
    instead.here = () => true
    expect(await read({}, { requestMs: 500 })).toEqual({ ok: false, reason: "timeout" })
  })

  it("says that nobody is there", async () => {
    const gone = createServer()
    await new Promise<void>((resolve) => gone.listen(0, "127.0.0.1", resolve))
    const free = (gone.address() as AddressInfo).port
    await new Promise((resolve) => gone.close(resolve))
    expect(await read({ card: `http://127.0.0.1:${free}/card` })).toEqual({ ok: false, reason: "unreachable" })
  })

  it.each(["127.0.0.1", "localhost", "[::1]", hostname()])("does not go to %s, which is inside", async (host) => {
    for (const scheme of ["http", "https"]) {
      expect(await read({ card: `${scheme}://${host}:${port}/card`, secret: "a2a-stock" }, { internal: [] }))
        .toEqual({ ok: false, reason: "blocked_address" })
    }
    expect(reached).toEqual([])
  })

  it("is not made with a secret that has no value or is the platform's own, or for another tenant", async () => {
    expect(await read({ secret: "a2a-unknown" })).toEqual({ ok: false, reason: "no_key" })
    expect(await read({ secret: "temporal" })).toEqual({ ok: false, reason: "no_key" })
    expect(await read({ tenant: "globex" as ReadCard["tenant"] })).toEqual({ ok: false, reason: "failed" })
    expect(await read({ card: "file:///etc/passwd" })).toEqual({ ok: false, reason: "failed" })
    const store = { ...secrets, get: () => Effect.fail(new Error("down")) } as unknown as SecretStore
    expect(await read({ secret: "a2a-stock" }, { store })).toEqual({ ok: false, reason: "failed" })
    expect(reached).toEqual([])
  })
})
