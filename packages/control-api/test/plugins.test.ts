import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, type PluginCatalog } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { Grant, PluginView } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

const entry = {
  id: "kb",
  title: "Knowledge base",
  publisher: "p",
  description: "d",
  license: "MIT",
  version: "1.0.0",
  image: "example/kb@sha256:abc",
  source: "manual",
  hash: "sha256:reviewed",
  assessment: [],
  secrets: [{ slot: "mcp.kb.password", description: "db password" }],
  tools: [{
    name: "orders.get",
    description: "d",
    sideEffect: "read" as const,
    classification: "public",
    capability: "kb.read",
    parameters: {}
  }]
}

const setup = async () => {
  const { store } = await freshStore({ sample: true })
  const calls: unknown[] = []
  const plugins: PluginCatalog = {
    list: () => [entry],
    content: () => ({ entry }) as never,
    call: (q) => Effect.sync(() => (calls.push(q), { articles: [] }))
  }
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: temporal.controller,
    plugins,
    scopes: {
      levels: ["organization", "tenant"],
      organization: {},
      tenants: { acme: { teams: [], secrets: ["kb-acme"] } }
    },
    ingestToken: "ingest",
    installerToken: "installer"
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const internal = (path: string, header: Record<string, string>, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...header, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const installer = (path: string, body?: unknown) =>
    internal(`/installer${path}`, { "x-installer-token": "installer" }, body)
  const bind = () =>
    call("PUT", "/api/config/bindings", "carol", {
      level: "tenant",
      scopeId: "",
      slot: "mcp.kb.password",
      secret: "kb-acme",
      allowOverride: false
    })
  const grant = (user = "carol", over: Record<string, unknown> = {}) =>
    call("POST", "/api/plugins/kb/grant", user, {
      entryHash: entry.hash,
      tools: ["orders.get"],
      reason: "reviewed",
      ...over
    })
  const view = async (user = "carol") => ((await (await call("GET", "/api/plugins", user)).json()) as PluginView[])[0]!
  const stored = async () => (await Effect.runPromise(store.listGrants()))[0] as Grant
  const report = (patch: Record<string, unknown>) =>
    installer("/status", { tenant: "acme", serverId: "kb", steps: [], ...patch })
  return { store, app, call, internal, installer, bind, grant, view, stored, report, calls }
}

describe("granting a catalog server", () => {
  it("is the tenant admin's decision; others may only look", async () => {
    const t = await setup()
    await t.bind()
    for (const user of ["mia", "bob"]) expect((await t.grant(user)).status).toBe(403)
    expect((await t.view("bob")).canGrant).toBe(false)
    expect(await (await t.call("GET", "/api/plugins", "alice")).json()).toEqual([])
    expect((await t.grant()).status).toBe(200)
    expect((await t.view()).grant).toMatchObject({ phase: "pending", grantedBy: "carol", revision: 1 })
    expect(
      (await Effect.runPromise(t.store.listAudit(runId("-")))).some((a) =>
        a.step === "plugin" && a.outcome.includes("granted")
      )
    )
      .toBe(true)
  })

  it("needs the reviewed entry, known tools, a reason and bound secrets", async () => {
    const t = await setup()
    expect((await t.grant()).status).toBe(400) // no secret bound yet
    await t.bind()
    expect((await t.grant("carol", { entryHash: "sha256:other" })).status).toBe(409)
    expect((await t.grant("carol", { tools: ["payments.refund"] })).status).toBe(400)
    expect((await t.grant("carol", { tools: [] })).status).toBe(400)
    expect((await t.grant("carol", { reason: "" })).status).toBe(400)
  })

  it("does not offer a tool that an API integration made at the same moment offers", async () => {
    const t = await setup()
    await t.bind()
    const create = () =>
      t.call("POST", "/api/integrations", "carol", {
        id: "orders",
        baseUrl: "https://orders.example",
        document: {
          openapi: "3.0.0",
          info: { title: "Orders" },
          paths: { "/orders": { get: { operationId: "get" } } }
        },
        operations: [{ id: "get", description: "Orders", classification: "internal" }]
      })
    for (let i = 0; i < 5; i++) {
      const both = await Promise.all([t.grant(), create()])
      expect(both.map((r) => r.status).sort()).toEqual([200, 409])
      await Effect.runPromise(t.store.deleteIntegration(tenantId("acme"), "orders"))
      const [grant] = await Effect.runPromise(t.store.listGrants())
      if (grant) await Effect.runPromise(t.store.deleteGrant(grant))
    }
  })

  it("shows which agents use its tools", async () => {
    expect((await (await setup()).view()).usedBy).toEqual(["refund-agent", "triage-agent"])
  })
})

describe("the installer", () => {
  it("has its own secret, which the ingest token is not", async () => {
    const t = await setup()
    expect((await t.internal("/installer/grants", { "x-installer-token": "ingest" })).status).toBe(403)
    expect((await t.internal("/installer/grants", { "x-ingest-token": "ingest" })).status).toBe(403)
    expect((await t.installer("/grants")).status).toBe(200)
  })

  it("reports progress, after which workers and the try button can use the server", async () => {
    const t = await setup()
    await t.bind()
    await t.grant()
    const tryIt = () => t.call("POST", "/api/plugins/kb/try", "carol", { tool: "orders.get", args: {} })
    const forWorker = async () =>
      (await t.internal("/internal/plugins/grants?tenant=acme", { "x-ingest-token": "ingest" })).json()
    expect((await tryIt()).status).toBe(409)
    expect(await forWorker()).toEqual([])

    expect((await t.report({ revision: 1, phase: "ready", url: "http://kb:5000/mcp", healthy: true })).status).toBe(200)
    expect(await forWorker()).toEqual([
      { serverId: "kb", entryHash: entry.hash, tools: ["orders.get"], url: "http://kb:5000/mcp" }
    ])
    expect((await t.call("POST", "/api/plugins/kb/try", "mia", { tool: "orders.get", args: {} })).status).toBe(403)
    expect((await tryIt()).status).toBe(200)
    expect(t.calls).toMatchObject([{ serverId: "kb", tenant: "acme", tool: "orders.get" }])
  })

  it("never calls a tool that changes something by hand: there would be no approval", async () => {
    const t = await setup()
    await t.bind()
    await t.grant()
    await t.report({ revision: 1, phase: "ready", url: "http://kb:5000/mcp", healthy: true })
    const [tool] = entry.tools
    const before = tool!.sideEffect
    Object.assign(tool!, { sideEffect: "write" })
    try {
      const tried = await t.call("POST", "/api/plugins/kb/try", "carol", { tool: "orders.get", args: {} })
      expect(tried.status).toBe(409)
      expect(t.calls).toEqual([])
    } finally {
      Object.assign(tool!, { sideEffect: before })
    }
  })

  it("cannot undo a removal with a late report", async () => {
    const t = await setup()
    await t.bind()
    await t.grant()
    expect((await t.call("DELETE", "/api/plugins/kb/grant", "mia")).status).toBe(403)
    expect((await t.call("DELETE", "/api/plugins/kb/grant", "carol")).status).toBe(200)
    expect((await t.report({ revision: 1, phase: "ready" })).status).toBe(409)
    expect(await t.stored()).toMatchObject({ desired: "removed", phase: "pending", revision: 2 })
    expect((await t.report({ revision: 2, phase: "removed" })).status).toBe(200)
    expect((await t.view()).grant).toBeUndefined()
  })
})
