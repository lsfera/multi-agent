import type { Peer } from "@agent-platform/arc-a2a/peers"
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalogRoot, type Source } from "@agent-platform/arc-db"
import { type PackPlan, PackPlanSchema, type PacksView, PacksViewSchema } from "@agent-platform/contracts"
import { testCatalogRoot, testPacksRoot } from "@agent-platform/testing"
import { Effect, Schema } from "effect"
import { expect } from "vitest"
import {
  createApp,
  demoUsers,
  DevAuthenticator,
  type Job,
  loadDataSources,
  loadPackCatalog,
  loadPluginCatalog,
  type PackCatalog,
  type RunController,
  type Scopes,
  type Store
} from "../../src"
import type { ChangeBus } from "../../src/edge/events"
import { freshStore } from "./store"

// An API with the test packs of packages/testing/packs and whatever they require, on a database of its own.

export const packs = await Effect.runPromise(loadPackCatalog(testPacksRoot))
export const plugins = await Effect.runPromise(loadPluginCatalog(testCatalogRoot, staticSecrets({})))
export const shop = (await Effect.runPromise(loadDataSources(dbCatalogRoot))).list().find((s) => s.id === "shop")!
export const stock: Peer = {
  id: "stock",
  card: "https://stock.example.com/a2a/stock/.well-known/agent-card.json",
  skill: "stock",
  secret: "a2a-stock",
  description: "Says what is in stock",
  classification: "internal",
  capability: "stock.ask",
  timeoutSeconds: 60
}

export const none = { teams: [], secrets: [] }
export const everything = {
  ...none,
  secrets: ["kb-reader-acme"],
  apiKeys: { "api-parcels": ["api.parcels.example"], "a2a-stock": ["stock.example.com"] },
  hookSecrets: ["hook-parcels"],
  databases: ["shop"],
  peers: ["stock"],
  a2aClients: { auditors: "a2a-acme-auditors" }
}
export const setupWith =
  (controller: RunController) =>
  async (
    given: {
      acme?: Scopes["tenants"][string]
      shop?: Source
      /** The peers in git. */
      peers?: Peer[]
      jobs?: Job[]
      packs?: PackCatalog
      controller?: RunController
      changes?: ChangeBus
      /** What the API is given instead of the store: one that fails, or that someone else writes to meanwhile. */
      over?: (store: Store) => Partial<Store>
    } = {}
  ) => {
    const { store, pool } = await freshStore()
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const app = createApp({
      store: { ...store, ...given.over?.(store) },
      ...(given.changes ? { changes: given.changes } : {}),
      auth: devAuth,
      devAuth,
      controller: given.controller ?? controller,
      ingestToken: "ingest",
      jobs: given.jobs ?? [],
      scopes: {
        levels: ["organization", "tenant", "team", "job"],
        organization: {},
        tenants: { acme: given.acme ?? everything, globex: none }
      },
      plugins,
      dataSources: { list: () => [given.shop ?? shop] },
      peers: { list: () => given.peers ?? [stock] },
      packs: given.packs ?? packs
    })
    const call = (method: string, path: string, user: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    const reason = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error]
    const ok = async (method: string, path: string, user: string, body?: unknown) => {
      const r = await call(method, path, user, body)
      expect(r.status, `${method} ${path}`).toBe(200)
      return r.json() as Promise<unknown>
    }
    const list = async (user = "carol"): Promise<PacksView> =>
      Schema.decodeUnknownSync(PacksViewSchema)(await ok("GET", "/api/packs", user))
    /** Decoded strictly: the answer has nothing the contract does not say. */
    const plan = async (pack: string, settings: Record<string, unknown> = {}, user = "carol"): Promise<PackPlan> =>
      Schema.decodeUnknownSync(PackPlanSchema)(await ok("POST", `/api/packs/${pack}/plan`, user, { settings }), {
        onExcessProperty: "error"
      })
    /** How many rows each table has. */
    const rows = async () => {
      const tables = await pool.query<{ name: string }>(
        "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"
      )
      const counts: Record<string, number> = {}
      for (const { name } of tables.rows) {
        counts[name] = Number((await pool.query(`SELECT count(*) AS n FROM "${name}"`)).rows[0].n)
      }
      return counts
    }
    const addApi = (id: string, operation: string, over: object = {}) =>
      ok("POST", "/api/integrations", "carol", {
        id,
        baseUrl: "https://ledger.example",
        document: { openapi: "3.0.0", info: { title: id }, paths: { "/x": { get: { operationId: operation } } } },
        operations: [{ id: operation, description: "d", classification: "internal" }],
        ...over
      })
    /** Previews a pack and installs exactly that. */
    const install = async (pack: string, settings: Record<string, unknown> = {}, user = "carol") => {
      const { hash } = await plan(pack, settings, user)
      return call("POST", `/api/packs/${pack}/install`, user, { settings, plan: hash })
    }
    /** Sends a file as the console would. */
    const upload = (file: Uint8Array, user = "carol") =>
      app.request("/api/packs", {
        method: "POST",
        headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/zip" },
        body: file as Uint8Array<ArrayBuffer>
      })
    return { app, store, pool, call, reason, ok, list, plan, install, upload, rows, addApi }
  }

export const address = "https://api.parcels.example/v2"
export const kinds = (p: PackPlan) => p.blockers.map((b) => b.kind)
