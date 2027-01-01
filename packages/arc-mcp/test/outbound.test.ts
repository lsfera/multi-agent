// The fetch that keeps to the outside of the network, used for addresses that nobody reviewed, against real servers on
// this machine: which addresses it does not reach, by name or by number, and what else it will not do.
import { certificate } from "@agent-platform/testing"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as createTlsServer } from "node:https"
import type { AddressInfo, Server } from "node:net"
import { hostname } from "node:os"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { fetchFailure, guardedFetch, isInternalAddress, type Network } from "../src/rest/outbound"

/** What reached a server: connections and not only requests, so that a handshake counts too. */
let reached: string[] = []
const answer = (request: IncomingMessage, response: ServerResponse) => {
  const chunks: Buffer[] = []
  request.on("data", (d) => chunks.push(d))
  request.on("end", () => {
    reached.push(`${request.method} ${request.url}`)
    if (request.url === "/moved") return void response.writeHead(307, { location: `${elsewhere}/taken` }).end("there")
    if (request.url === "/hangs") return
    if (request.url === "/big") return void response.end("x".repeat(101))
    if (request.url === "/just") return void response.end("x".repeat(100))
    if (request.url === "/gone") return void response.writeHead(404, { "content-type": "text/plain" }).end("no such")
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      method: request.method,
      authorization: request.headers.authorization ?? null,
      type: request.headers["content-type"] ?? null,
      body: Buffer.concat(chunks).toString()
    }))
  })
}
const listening = <S extends Server>(server: S, host: string, port = 0) =>
  new Promise<S>((resolve) => server.listen(port, host, () => resolve(server)))
const portOf = (server: Server) => (server.address() as AddressInfo).port

// "::" takes IPv4 too, so every address of this machine leads to it.
const here = createServer(answer)
const other = createServer(answer)
let port = 0
let elsewhere = ""

beforeAll(async () => {
  await Promise.all([listening(here, "::"), listening(other, "127.0.0.1")])
  here.on("connection", () => reached.push("connected"))
  other.on("connection", () => reached.push("connected to the other"))
  port = portOf(here)
  elsewhere = `http://127.0.0.1:${portOf(other)}`
})
afterAll(() => {
  for (const server of [here, other]) {
    server.closeAllConnections()
    server.close()
  }
})
beforeEach(() => void (reached = []))

const most = () => 100_000
const why = async (url: string, hosts: string[] = [], network?: Network, init?: RequestInit) =>
  guardedFetch(new Set(hosts), most, network)(url, init).then(
    (response) => `answered ${response.status}`,
    (e: unknown) => fetchFailure(e).failure
  )

describe("an address that is inside, of a host that is not listed", () => {
  const inside = () => [
    "127.0.0.1",
    "localhost",
    "[::1]",
    // The same number written otherwise, and addresses that carry it.
    "2130706433",
    "0x7f.1",
    "[::ffff:127.0.0.1]",
    "[::ffff:0:127.0.0.1]",
    "0.0.0.0",
    "[::]",
    // A name that resolves to an address of a private network, as a container's own does.
    hostname(),
    "localhost."
  ]

  it("is not reached over plain http", async () => {
    for (const host of inside()) {
      expect([host, await why(`http://${host}:${port}/`)]).toEqual([host, "blocked_address"])
    }
    expect(reached).toEqual([])
  })

  // Over TLS, so that it is the address that refuses it and not the missing TLS.
  it("is not reached over TLS either: not so much as a connection is made", async () => {
    for (const host of inside()) {
      expect([host, await why(`https://${host}:${port}/`)]).toEqual([host, "blocked_address"])
    }
    expect(reached).toEqual([])
  })

  it.each(["10.0.0.1", "169.254.169.254", "192.168.1.1", "172.20.0.1", "100.100.100.200", "[fd00:ec2::254]"])(
    "is not tried at %s",
    async (host) => {
      expect(await why(`https://${host}/latest/meta-data`)).toBe("blocked_address")
    }
  )

  it("counts the address a cloud's own services listen on as inside", () => {
    expect(isInternalAddress("168.63.129.16")).toBe(true)
    expect(isInternalAddress("203.0.113.1")).toBe(false)
  })
})

describe("a host the operator listed", () => {
  it("is reached over plain http, by each name it is listed under", async () => {
    for (const [host, listed] of [["127.0.0.1", "127.0.0.1"], ["localhost", "localhost"], ["[::1]", "::1"]]) {
      expect([host, await why(`http://${host}:${port}/`, [listed!])]).toEqual([host, "answered 200"])
    }
    expect(await why(`http://${hostname()}:${port}/`, [hostname()])).toBe("answered 200")
  })

  it("is listed by that name alone", async () => {
    expect(await why(`http://127.0.0.1:${port}/`, ["localhost"])).toBe("blocked_address")
    expect(await why(`http://localhost:${port}/`, ["127.0.0.1"])).toBe("blocked_address")
    expect(reached).toEqual([])
  })
})

describe("what is asked and answered", () => {
  const listed = (path: string, init?: RequestInit, maxBytes = most) =>
    guardedFetch(new Set(["127.0.0.1"]), maxBytes)(`http://127.0.0.1:${port}${path}`, init)
  const failure = (path: string, init?: RequestInit, maxBytes?: () => number) =>
    listed(path, init, maxBytes).then(() => undefined, fetchFailure)

  it("goes as fetch sends it, and comes back as fetch gives it", async () => {
    const sent = await listed("/", {
      method: "POST",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: "{\"a\":\"è\"}"
    })
    expect([sent.ok, sent.status, sent.headers.get("content-type")]).toEqual([true, 200, "application/json"])
    expect(await sent.json()).toEqual({
      method: "POST",
      authorization: "Bearer t",
      type: "application/json",
      body: "{\"a\":\"è\"}"
    })
    expect(await (await listed("/")).json()).toMatchObject({ method: "GET", authorization: null })
    const gone = await listed("/gone")
    expect([gone.ok, gone.status, await gone.text()]).toEqual([false, 404, "no such"])
  })

  it("follows no redirect, whatever the caller asks of it", async () => {
    for (const redirect of ["follow", "manual", "error"] as const) {
      expect(await failure("/moved", { redirect })).toEqual({ failure: "refused", status: 307 })
    }
    // Nothing went where it led.
    expect(reached.filter((r) => r.includes("taken") || r.includes("other"))).toEqual([])
  })

  it("reads no more than it is told to, by the request's method", async () => {
    expect(await (await listed("/just", undefined, () => 100)).text()).toHaveLength(100)
    expect(await failure("/big", undefined, () => 100)).toEqual({ failure: "too_large" })
    const byMethod = (method: string) => method === "GET" ? 100 : 1000
    const post = await guardedFetch(new Set(["127.0.0.1"]), byMethod)(`http://127.0.0.1:${port}/big`, {
      method: "POST"
    })
    expect(await post.text()).toHaveLength(101)
  })

  it("gives up when it is told to, and says when nobody is there", async () => {
    expect(await failure("/hangs", { signal: AbortSignal.timeout(200) })).toEqual({ failure: "timeout" })
    expect(await failure("/", { signal: AbortSignal.abort() })).toEqual({ failure: "timeout" })
    const gone = await listening(createServer(), "127.0.0.1")
    const at = portOf(gone)
    await new Promise((resolve) => gone.close(resolve))
    expect(await why(`http://127.0.0.1:${at}/`, ["127.0.0.1"])).toBe("unreachable")
  })

  it("takes no address with a name and a password in it, and no other protocol", async () => {
    expect(await why(`http://a:b@127.0.0.1:${port}/`, ["127.0.0.1"])).toBe("unreachable")
    expect(await why("file:///etc/passwd", ["127.0.0.1"])).toBe("blocked_address")
    expect(reached).toEqual([])
  })
})

// A name may resolve to another address each time it is asked. What is judged is the address that is connected to, every
// time. Here 127.0.0.2 stands for an address outside, as a test has no other: it serves a name over TLS, and then the
// same name leads to 127.0.0.1.
describe("a name that leads inside after it led outside", () => {
  const trusted = getCACertificates("default")
  let outside: Server
  let inside: Server
  let at = 0
  let leads = "127.0.0.2"
  const network: Network = {
    resolve: (_, __, callback) => callback(null, [{ address: leads, family: 4 }]),
    isInternal: (address) => address !== "127.0.0.2" && isInternalAddress(address)
  }

  beforeAll(async () => {
    const tls = await certificate(["peer.test"])
    setDefaultCACertificates([...trusted, tls.ca])
    outside = await listening(createTlsServer({ key: tls.key, cert: tls.cert }, answer), "127.0.0.2")
    at = portOf(outside)
    inside = await listening(createTlsServer({ key: tls.key, cert: tls.cert }, answer), "127.0.0.1", at)
    inside.on("connection", () => reached.push("connected inside"))
  })
  afterAll(() => {
    setDefaultCACertificates(trusted)
    for (const server of [outside, inside]) server.close()
  })

  it("is not reached the second time", async () => {
    leads = "127.0.0.2"
    expect(await why(`https://peer.test:${at}/card`, [], network)).toBe("answered 200")
    expect(reached).toEqual(["GET /card"])
    leads = "127.0.0.1"
    expect(await why(`https://peer.test:${at}/send`, [], network, { method: "POST" })).toBe("blocked_address")
    expect(reached).toEqual(["GET /card"])
  })

  it("is not reached when any of its addresses is inside", async () => {
    const both: Network = {
      ...network,
      resolve: (_, __, callback) =>
        callback(null, [{ address: "127.0.0.2", family: 4 }, { address: "10.0.0.1", family: 4 }])
    }
    expect(await why(`https://peer.test:${at}/card`, [], both)).toBe("blocked_address")
    expect(reached).toEqual([])
  })
})
