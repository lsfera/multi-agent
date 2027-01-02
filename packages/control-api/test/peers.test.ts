// Which peers a tenant has: those git reviewed, listed for it, with a token permitted for that peer's host only.
import { loadPeers, mayCall, type Peer, peersRoot } from "@agent-platform/arc-a2a/peers"
import { RunEventSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { tenantId } from "../src/domain/ids"
import type { Scopes } from "../src/domain/scopes"
import type { DefinitionsView } from "../src/domain/types"
import { usablePeers } from "../src/service/sources"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

const peer: Peer = {
  id: "stock",
  card: "https://stock.example.com/a2a/stock/.well-known/agent-card.json",
  skill: "stock",
  secret: "a2a-stock",
  description: "Says what is in stock",
  classification: "internal",
  capability: "stock.ask",
  timeoutSeconds: 60
}
const scopes = (over: object): Scopes => ({
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], ...over } }
})
const usable = (over: object) =>
  usablePeers(tenantId("acme"), scopes(over), { list: () => [peer] }, []).map((p) => p.peer.id)

describe("a tenant's peers", () => {
  it("are those listed for it, whose token may go to that host", () => {
    const apiKeys = { "a2a-stock": ["stock.example.com"] }
    expect(usable({ peers: ["stock"], apiKeys })).toEqual(["stock"])
    expect(usable({ apiKeys })).toEqual([])
    expect(usable({ peers: ["stock"] })).toEqual([])
    expect(usable({ peers: ["stock"], apiKeys: { "a2a-stock": ["other.example.com"] } })).toEqual([])
  })

  it("are called over TLS, unless on this machine or a host named internal", () => {
    const internal = new Set(["b.internal"])
    expect(mayCall("https://anywhere.example.com/card", internal)).toBe(true)
    expect(mayCall("http://127.0.0.1:1/card", internal)).toBe(true)
    expect(mayCall("http://b.internal/card", internal)).toBe(true)
    expect(mayCall("http://stock.example.com/card", internal)).toBe(false)
    expect(mayCall("https://user:pw@stock.example.com/card", internal)).toBe(false)
    expect(mayCall("file:///etc/passwd", internal)).toBe(false)
  })

  it("are read from git strictly: every field, no other, and the folder's name", async () => {
    const read = async (content: object) => {
      const root = await mkdtemp(join(tmpdir(), "peers-"))
      await mkdir(join(root, "stock"))
      await writeFile(join(root, "stock", "peer.json"), JSON.stringify(content))
      return Effect.runPromise(loadPeers(root))
    }
    expect(await read(peer)).toEqual([peer])
    const { timeoutSeconds: _, ...missing } = peer
    for (const bad of [missing, { ...peer, token: "x" }, { ...peer, id: "other" }, { ...peer, card: "ftp://x" }]) {
      await expect(read(bad)).rejects.toThrow("peer stock")
    }
  })
})

describe("the peers in this repository", () => {
  it("are usable by the tenant whose agents ask them, over TLS, and told public things only", async () => {
    const json = async (path: string) =>
      JSON.parse(await readFile(new URL(`../../../${path}`, import.meta.url), "utf8"))
    const shipped = await Effect.runPromise(loadPeers(peersRoot))
    const given = usablePeers(tenantId("acme"), await json("config/scopes.json"), { list: () => shipped }, [])
      .map((p) => p.peer)
    const agents = "tenants/acme/agents"
    const files = await readdir(new URL(`../../../${agents}`, import.meta.url))
    const specs: Array<{ peers?: string[] }> = await Promise.all(files.map((name) => json(`${agents}/${name}`)))
    expect(given.map((p) => p.id).sort()).toEqual([...new Set(specs.flatMap((s) => s.peers ?? []))].sort())
    expect(given.map((p) => p.id)).toEqual(shipped.map((p) => p.id))
    expect(shipped.every((p) => mayCall(p.card, new Set()) && p.classification === "public")).toBe(true)
  })
})

describe("a record written before a peer's answer named its task", () => {
  it("still reads", () => {
    const old = {
      id: "r:1:1:0",
      runId: "r",
      ts: "2026-12-17T10:00:00.000Z",
      attempt: 1,
      kind: "peer",
      step: 1,
      peer: "stock",
      taskId: "t",
      status: "succeeded"
    }
    expect(Schema.decodeUnknownSync(RunEventSchema)(old)).toMatchObject({ kind: "peer" })
  })
})

describe("an agent made in the console with peers", () => {
  const spec = (over: object = {}) => ({
    id: "orders",
    name: "Orders",
    description: "Orders",
    riskTier: "standard",
    instructions: "Ask the peer.",
    tools: [],
    peers: ["stock"],
    output: { answer: { type: "string", description: "The answer" } },
    limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
    model: { provider: "ollama", id: "stand-in" },
    ...over
  })

  it("names only peers the tenant has, and is in no team", async () => {
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const app = createApp({
      store: (await freshStore()).store,
      auth: devAuth,
      devAuth,
      controller: temporal.controller,
      peers: { list: () => [peer] },
      scopes: scopes({
        peers: ["stock"],
        apiKeys: { "a2a-stock": ["stock.example.com"] },
        a2aClients: { ordering: "a2a-ordering" }
      })
    })
    const call = (method: string, path: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${devAuth.issue("carol", Date.now())}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
    const create = async (over: object = {}) => {
      const res = await call("POST", "/api/definitions/agents", spec(over))
      return res.status === 200 ? "ok" : (await res.json() as { error: string }).error
    }
    const view = await (await call("GET", "/api/definitions")).json() as DefinitionsView
    expect(view.peers).toEqual([
      { id: "stock", description: peer.description, host: "stock.example.com", classification: "internal" }
    ])
    expect(view.a2aClients).toEqual(["ordering"])
    expect(await create({ peers: ["elsewhere"] })).toBe("elsewhere is not one of this tenant's peers")
    expect(await create()).toBe("ok")
    expect(await create({ id: "lead", peers: undefined, team: ["orders"] }))
      .toBe("orders asks peers, so it cannot be in a team")
  })
})
