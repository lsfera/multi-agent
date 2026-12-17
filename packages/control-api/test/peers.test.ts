// Which peers a tenant has: those git reviewed, listed for it, with a token permitted for that peer's host only.
import { loadPeers, mayCall, type Peer, peersRoot } from "@agent-platform/arc-a2a/peers"
import { Effect } from "effect"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { tenantId } from "../src/ids"
import type { Scopes } from "../src/scopes"
import { usablePeers } from "../src/service/sources"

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
const usable = (over: object) => usablePeers(tenantId("acme"), scopes(over), { list: () => [peer] }).map((p) => p.id)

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
    expect(await Effect.runPromise(loadPeers(peersRoot))).toEqual([])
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
