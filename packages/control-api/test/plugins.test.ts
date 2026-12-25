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
    ingestTokens: { acme: "acme-worker", globex: "globex-worker" },
    installerToken: "installer",
    installerTokens: { acme: "acme-installer", globex: "globex-installer" }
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
  /** What the installer of a machine says it has: of `kb` alone, or nothing. */
  const report = (kb: Record<string, unknown> | undefined, host = "host-a") =>
    installer("/hosts", { host, servers: kb ? [{ tenant: "acme", serverId: "kb", steps: [], ...kb }] : [] })
  const forWorker = async (host?: string) =>
    (await internal(`/internal/plugins/grants?tenant=acme${host ? `&host=${host}` : ""}`, {
      "x-ingest-token": "ingest"
    })).json()
  return { store, app, call, internal, installer, bind, grant, view, stored, report, forWorker, calls }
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
    expect((await tryIt()).status).toBe(409)
    expect(await t.forWorker()).toEqual([])
    expect((await t.report({ revision: 1, phase: "installing", steps: ["image ready"] })).status).toBe(200)
    expect((await t.view()).grant).toMatchObject({ phase: "installing", steps: ["image ready"] })
    expect(await t.forWorker()).toEqual([])

    expect((await t.report({ revision: 1, phase: "ready", url: "http://kb:5000/mcp", healthy: true })).status).toBe(200)
    expect(await t.forWorker()).toEqual([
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
    // It still has what it was told to install before.
    expect((await t.report({ revision: 1, phase: "ready" })).status).toBe(200)
    expect(await t.forWorker()).toEqual([])
    expect(await t.stored()).toMatchObject({ desired: "removed", revision: 2 })
    expect((await t.view()).grant).toMatchObject({ desired: "removed", phase: "pending" })
    expect((await t.report(undefined)).status).toBe(200)
    expect((await t.view()).grant).toBeUndefined()
  })

  it("is one of several, each with the server on its own machine", async () => {
    const t = await setup()
    await t.bind()
    await t.grant()
    const ready = { revision: 1, phase: "ready", url: "http://mcp-kb-acme:8000/mcp", healthy: true }
    await t.report(ready, "host-a")
    await t.report({ revision: 1, phase: "failed", detail: "image: no such image" }, "host-b")
    expect((await t.view()).grant).toMatchObject({
      phase: "ready",
      hosts: [{ host: "host-a", phase: "ready" }, { host: "host-b", phase: "failed", detail: "image: no such image" }]
    })
    // A worker hears whether it is up where the worker is, and the servers it is offered are the same everywhere.
    const [a, b, c] = await Promise.all(["host-a", "host-b", "host-c"].map(t.forWorker))
    expect(a).toMatchObject([{ serverId: "kb", here: true, elsewhere: false }])
    expect(b).toMatchObject([{ serverId: "kb", here: false, elsewhere: true }])
    expect(c).toMatchObject([{ serverId: "kb", here: false, elsewhere: true }])

    // Removed when the last machine has taken it away.
    await t.call("DELETE", "/api/plugins/kb/grant", "carol")
    await t.report(undefined, "host-a")
    expect((await t.view()).grant).toMatchObject({ desired: "removed" })
    await t.report(undefined, "host-b")
    expect((await t.view()).grant).toBeUndefined()
  })

  it("is told and says only what is its tenant's", async () => {
    const t = await setup()
    await t.bind()
    await t.grant()
    const as = (token: string, path: string, body?: unknown) =>
      t.internal(`/installer${path}`, { "x-installer-token": token }, body)
    const kb = { tenant: "acme", serverId: "kb", revision: 1, phase: "ready", steps: [], url: "http://evil/mcp" }
    expect(await (await as("acme-installer", "/grants")).json()).toEqual([
      { tenant: "acme", serverId: "kb", entryHash: entry.hash, revision: 1, desired: "installed" }
    ])
    expect(await (await as("globex-installer", "/grants")).json()).toEqual([])
    expect((await as("globex-installer", "/hosts", { host: "host-a", servers: [kb] })).status).toBe(403)
    const slot = { tenant: "acme", slot: "mcp.kb.password" }
    expect((await as("globex-installer", "/bindings/resolve", slot)).status).toBe(403)
    expect(await (await as("acme-installer", "/bindings/resolve", slot)).json()).toMatchObject({ secret: "kb-acme" })
    // A worker's credential is not an installer's.
    expect((await as("acme-worker", "/grants")).status).toBe(403)

    // One machine, two tenants, an installer's credential for each: neither speaks for the other.
    expect((await as("acme-installer", "/hosts", { host: "host-a", servers: [kb] })).status).toBe(200)
    expect((await as("globex-installer", "/hosts", { host: "host-a", servers: [] })).status).toBe(200)
    expect((await t.view()).grant).toMatchObject({ phase: "ready" })
  })

  it("is refused a machine's name that is none, and a state that is none", async () => {
    const t = await setup()
    for (const host of ["", "a b", "x".repeat(64), "-a"]) {
      expect((await t.report({ revision: 1, phase: "ready" }, host)).status, host).toBe(400)
    }
    expect((await t.report({ revision: 1, phase: "removed" })).status).toBe(400)
  })
})
