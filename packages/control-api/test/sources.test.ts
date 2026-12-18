// Where an agent's tools come from besides the APIs saved in the console: the data sources of db-catalog/ a tenant has,
// and catalog servers hosted elsewhere. The shop source as it ships; the hosted server a real MCP server over HTTP.
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalogRoot, type Source } from "@agent-platform/arc-db"
import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import { INPUT_SCHEMA, serveHttp } from "@agent-platform/arc-mcp/testing"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Effect } from "effect"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  createApp,
  type DataSourceCatalog,
  demoUsers,
  DevAuthenticator,
  type Job,
  jobId,
  loadDataSources,
  loadPluginCatalog,
  type Scopes,
  tenantId
} from "../src"
import { runId } from "../src/domain/ids"
import type { DefinitionsView, JobView, PluginView } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const manifest = {
  server: { id: "hosted-kb", name: "fake", version: "1.0.0" },
  tools: [{
    name: "hosted-kb.search",
    remoteName: "search",
    inputSchemaDigest: canonicalHash(INPUT_SCHEMA),
    description: "Search articles",
    sideEffect: "read",
    classification: "public",
    capability: "kb.read",
    parameters: { query: { type: "string" } },
    result: { kind: "rows", key: "articles", fields: { articleId: { type: "string" }, title: { type: "string" } } }
  }]
}
const hostedEntry = (url: string) => ({
  id: "hosted-kb",
  title: "Hosted knowledge base",
  publisher: "Test",
  description: "Searches articles",
  license: "MIT",
  source: { kind: "manual" },
  version: "1.0.0",
  hosted: { url, key: { slot: "mcp.hosted-kb.key", defaultName: "hosted-kb-acme", description: "Its API key" } },
  assessment: ["Reads articles only."]
})

const scopes: Scopes = {
  levels: ["organization", "tenant", "job"],
  organization: {},
  tenants: {
    acme: { teams: [], secrets: ["db-acme-staff", "hosted-kb-acme", "hosted-kb-acme-next"], databases: ["shop"] },
    globex: { teams: [], secrets: [] }
  }
}
const staffJob: Job = {
  id: jobId("customer-check"),
  tenant: tenantId("acme"),
  name: "Customer check",
  agentId: "staff-helper",
  input: { question: "What is open for C-1?" },
  manual: true
}
/** A job on a schedule whose agent searches the hosted server. */
const kbJob: Job = {
  id: jobId("kb-nightly"),
  tenant: tenantId("acme"),
  name: "Nightly article check",
  agentId: "kb-helper",
  input: { question: "billing" },
  manual: false,
  schedule: { every: "1d", overlap: "skip" }
}
const staffAgent = {
  id: "staff-helper",
  name: "Staff helper",
  description: "Answers about customers",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["shop.open_tickets"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

let kb: Awaited<ReturnType<typeof serveHttp>>
let root = ""
let shop: Source

beforeAll(async () => {
  kb = await serveHttp({ token: "the-key" })
  root = await mkdtemp(join(tmpdir(), "hosted-catalog-"))
  await mkdir(join(root, "hosted-kb"))
  await writeFile(join(root, "hosted-kb", "entry.json"), JSON.stringify(hostedEntry(kb.url)))
  await writeFile(join(root, "hosted-kb", "manifest.json"), JSON.stringify(manifest))
  // A second server, without a key, whose tool is not named after it: as a catalog tool may be.
  await mkdir(join(root, "kb2"))
  const { key: _, ...open } = hostedEntry(kb.url).hosted
  await writeFile(join(root, "kb2", "entry.json"), JSON.stringify({ ...hostedEntry(kb.url), id: "kb2", hosted: open }))
  await writeFile(
    join(root, "kb2", "manifest.json"),
    JSON.stringify({
      server: { ...manifest.server, id: "kb2" },
      tools: [{ ...manifest.tools[0], name: "articles.search" }]
    })
  )
  shop = (await Effect.runPromise(loadDataSources(dbCatalogRoot))).list().find((s) => s.id === "shop")!
})
afterAll(async () => {
  await kb?.close()
  await rm(root, { recursive: true, force: true })
})

const setup = async () => {
  const { store } = await freshStore()
  // What the deployment's db-catalog holds; a test changes it as a commit would.
  let sources: readonly Source[] = [shop]
  const dataSources: DataSourceCatalog = { list: () => sources }
  const plugins = await Effect.runPromise(loadPluginCatalog(root, staticSecrets({ "hosted-kb-acme": ["the-key"] })))
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    scopes,
    jobs: [staffJob, kbJob],
    dataSources,
    plugins,
    ingestToken: "ingest",
    installerToken: "installer"
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const json = async (method: string, path: string, user: string, body?: unknown) => {
    const response = await call(method, path, user, body)
    expect(response.status, `${method} ${path}`).toBe(200)
    return response.json() as Promise<any>
  }
  const internal = async (path: string, header: Record<string, string>, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { ...header, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const worker = (path: string, body?: unknown) => internal(path, { "x-ingest-token": "ingest" }, body)
  const bindKey = (secret = "hosted-kb-acme") =>
    json("PUT", "/api/config/bindings", "carol", {
      level: "tenant",
      scopeId: "",
      slot: "mcp.hosted-kb.key",
      secret,
      allowOverride: false
    })
  const plugin = async () =>
    ((await json("GET", "/api/plugins", "carol")) as PluginView[]).find((p) => p.id === "hosted-kb")!
  const grant = async () =>
    json("POST", "/api/plugins/hosted-kb/grant", "carol", {
      entryHash: (await plugin()).hash,
      tools: ["hosted-kb.search"],
      reason: "support searches it"
    })
  /** The staff agent as a worker registers it, serving the data source at the version it has. */
  const register = async (version = canonicalHash(shop)) => {
    const spec = await Effect.runPromise(decodeSpec(staffAgent))
    const response = await worker("/internal/agents", {
      integrations: { shop: version },
      tenant: "acme",
      id: spec.id,
      name: spec.name,
      description: spec.description,
      riskTier: spec.riskTier,
      specHash: specHash(spec),
      spec,
      tools: [{
        name: "shop.open_tickets",
        description: "A customer's open support tickets.",
        sideEffect: "read",
        classification: "internal",
        capability: "shop.read"
      }],
      limits: spec.limits
    })
    expect(response.status).toBe(200)
  }
  /** The knowledge base agent as a worker registers it, serving the granted server. */
  const registerKb = async () => {
    const spec = await Effect.runPromise(decodeSpec({ ...staffAgent, id: "kb-helper", tools: ["hosted-kb.search"] }))
    const response = await worker("/internal/agents", {
      integrations: { "hosted-kb": (await plugin()).hash },
      tenant: "acme",
      id: spec.id,
      name: spec.name,
      description: spec.description,
      riskTier: spec.riskTier,
      specHash: specHash(spec),
      spec,
      tools: [{
        name: "hosted-kb.search",
        description: "Search articles",
        sideEffect: "read",
        classification: "public",
        capability: "kb.read"
      }],
      limits: spec.limits
    })
    expect(response.status).toBe(200)
  }
  const job = async (id: string = staffJob.id) =>
    ((await json("GET", "/api/jobs", "mia")) as JobView[]).find((j) => j.id === id)!
  const admit = async (id: string = staffJob.id) =>
    call("POST", `/api/jobs/${id}/admit`, "mia", {
      release: (await job(id)).release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
  const change = (next: readonly Source[]) => (sources = next)
  /** The jobs whose schedules Temporal was last told to keep. */
  const scheduled = async () => (await probe.schedules()).map((j) => j.jobId)
  return {
    store,
    call,
    json,
    internal,
    worker,
    bindKey,
    plugin,
    grant,
    register,
    registerKb,
    job,
    admit,
    change,
    scheduled
  }
}

describe("a data source", () => {
  it("offers its queries to the tenants that have it, saying where they come from", async () => {
    const t = await setup()
    const offered = ((await t.json("GET", "/api/definitions", "carol")) as DefinitionsView).tools
    expect(offered.filter((x) => x.source === "database").map((x) => x.name).sort()).toEqual(
      shop.queries.map((q) => q.name).sort()
    )
    expect(offered.find((x) => x.name === "shop.refunds")).toMatchObject({
      sourceId: "shop",
      classification: "confidential"
    })
    const other = ((await t.json("GET", "/api/definitions", "zed")) as DefinitionsView).tools
    expect(other.filter((x) => x.source === "database")).toEqual([])
  })

  it("is listed for a worker with its version, for its tenant only", async () => {
    const t = await setup()
    expect(await (await t.worker("/internal/databases?tenant=acme")).json()).toEqual([
      { id: "shop", version: canonicalHash(shop) }
    ])
    expect(await (await t.worker("/internal/databases?tenant=globex")).json()).toEqual([])
    expect((await t.internal("/internal/databases?tenant=acme", { "x-ingest-token": "wrong" })).status).toBe(403)
  })

  it("wins its id over an integration saved before it was added", async () => {
    const t = await setup()
    await Effect.runPromise(t.store.insertIntegration({
      tenant: tenantId("acme"),
      id: "shop",
      title: "Shop API",
      baseUrl: "https://shop.example",
      tools: [{
        name: "shop.listOrders",
        operationId: "listOrders",
        path: "/orders",
        description: "Orders",
        classification: "internal",
        capability: "shop.read",
        parameters: []
      }],
      createdBy: "carol",
      createdAt: "2026-12-14T10:00:00.000Z"
    }))
    const offered = ((await t.json("GET", "/api/definitions", "carol")) as DefinitionsView).tools
    expect(offered.find((x) => x.name === "shop.listOrders")).toBeUndefined()
    expect(offered.filter((x) => x.sourceId === "shop").every((x) => x.source === "database")).toBe(true)
  })

  it("keeps its tools: an API integration cannot offer one of them too", async () => {
    const t = await setup()
    const kb2 = ((await t.json("GET", "/api/plugins", "carol")) as PluginView[]).find((p) => p.id === "kb2")!
    await t.json("POST", "/api/plugins/kb2/grant", "carol", {
      entryHash: kb2.hash,
      tools: ["articles.search"],
      reason: "support searches it"
    })
    const response = await t.call("POST", "/api/integrations", "carol", {
      id: "articles",
      baseUrl: "https://articles.example",
      document: {
        openapi: "3.0.0",
        info: { title: "Articles" },
        paths: { "/search": { get: { operationId: "search" } } }
      },
      operations: [{ id: "search", description: "Search", classification: "public" }]
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: "articles.search is offered by catalog kb2 already" })
  })

  it("keeps its id: an API integration cannot take it", async () => {
    const t = await setup()
    const response = await t.call("POST", "/api/integrations", "carol", {
      id: "shop",
      baseUrl: "https://shop.example",
      document: { openapi: "3.0.0", info: { title: "Shop" }, paths: { "/x": { get: { operationId: "x" } } } },
      operations: [{ id: "x", description: "X", classification: "internal" }]
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: expect.stringMatching(/data source already has this id/) })
  })

  it("is part of a job's release: a change to its queries makes the admission stale", async () => {
    const t = await setup()
    // A worker serving another version of the source does not serve this release.
    await t.register("sha256:" + "0".repeat(64))
    expect((await t.admit()).status).toBe(409)
    await t.register()
    expect((await t.admit()).status).toBe(200)
    const admitted = await t.job()
    expect(admitted.admission).toMatchObject({
      status: "admitted",
      versions: { integrations: { shop: canonicalHash(shop) } }
    })
    // What was admitted can be read back: the queries as reviewed.
    const kept = await t.json("GET", `/api/definitions/versions/data_source/${canonicalHash(shop)}`, "mia")
    expect(kept.content).toEqual(shop)

    t.change([{ ...shop, queries: shop.queries.map((q) => ({ ...q, sql: `${q.sql} LIMIT 10` })) }])
    expect((await t.job()).admission.status).toBe("stale")
    // Taken away from the tenant, it is not offered and no longer part of the release.
    t.change([])
    expect((await t.job()).admission.status).toBe("stale")
  })
})

describe("a tool two sources offer", () => {
  it("is not offered, and an agent that names it is refused", async () => {
    const t = await setup()
    await t.bindKey()
    await t.grant()
    // Saved before ids had to be unique across sources: an integration that offers the catalog server's tool too.
    await Effect.runPromise(t.store.insertIntegration({
      tenant: tenantId("acme"),
      id: "articles",
      title: "Articles",
      baseUrl: "https://articles.example",
      tools: [{
        name: "hosted-kb.search",
        operationId: "search",
        path: "/search",
        description: "Search",
        classification: "public",
        capability: "articles.read",
        parameters: []
      }],
      createdBy: "carol",
      createdAt: "2026-12-14T10:00:00.000Z"
    }))
    const offered = ((await t.json("GET", "/api/definitions", "carol")) as DefinitionsView).tools
    expect(offered.filter((x) => x.name === "hosted-kb.search")).toEqual([])
    const made = await t.call("POST", "/api/definitions/agents", "carol", {
      ...staffAgent,
      id: "kb-helper",
      tools: ["hosted-kb.search"]
    })
    expect(made.status).toBe(400)
    expect(await made.json()).toMatchObject({
      error: "hosted-kb.search is offered by both api articles and catalog hosted-kb"
    })
  })
})

describe("a hosted catalog server", () => {
  it("is ready once granted, never reaches the installer, and is tried with the key bound to its slot", async () => {
    const t = await setup()
    expect(await t.plugin()).toMatchObject({ hosted: { url: kb.url }, secrets: [{ slot: "mcp.hosted-kb.key" }] })
    expect((await t.plugin()).image).toBeUndefined()
    await t.bindKey()
    await t.grant()
    expect((await t.plugin()).grant).toMatchObject({
      phase: "ready",
      url: kb.url,
      steps: ["hosted: nothing to install"]
    })
    expect(await (await t.internal("/installer/grants", { "x-installer-token": "installer" })).json()).toEqual([])
    expect(await (await t.worker("/internal/plugins/grants?tenant=acme")).json()).toEqual([
      { serverId: "hosted-kb", entryHash: (await t.plugin()).hash, tools: ["hosted-kb.search"], url: kb.url }
    ])
    const offered = ((await t.json("GET", "/api/definitions", "carol")) as DefinitionsView).tools
    expect(offered).toContainEqual(expect.objectContaining({ name: "hosted-kb.search", source: "catalog" }))

    const tried = await t.json("POST", "/api/plugins/hosted-kb/try", "carol", {
      tool: "hosted-kb.search",
      args: { query: "billing" }
    })
    expect(tried).toEqual({ result: { articles: [{ articleId: "A-1", title: "billing" }] } })
  })

  it("is removed at once, as nothing was installed", async () => {
    const t = await setup()
    await t.bindKey()
    await t.grant()
    await t.json("DELETE", "/api/plugins/hosted-kb/grant", "carol")
    expect((await t.plugin()).grant).toBeUndefined()
    expect(await (await t.worker("/internal/plugins/grants?tenant=acme")).json()).toEqual([])
    expect(
      (await Effect.runPromise(t.store.listAudit(runId("-")))).some((a) =>
        a.step === "plugin" && a.outcome === "acme hosted-kb removed by carol"
      )
    ).toBe(true)
  })

  it("that was installed before goes through the installer: removed there, and not granted as hosted until then", async () => {
    const t = await setup()
    await t.bindKey()
    // A grant made while the entry was installed: its container still runs.
    await Effect.runPromise(t.store.putGrant({
      tenant: tenantId("acme"),
      serverId: "hosted-kb",
      entryHash: "sha256:installed-before",
      tools: ["hosted-kb.search"],
      reason: "r",
      grantedBy: "carol",
      grantedAt: "2026-12-14T10:00:00.000Z",
      desired: "installed",
      revision: 1,
      phase: "ready",
      steps: [],
      url: "http://mcp-hosted-kb-acme:8000/mcp",
      updatedAt: "2026-12-14T10:00:00.000Z"
    }))
    const installer = async () =>
      (await (await t.internal("/installer/grants", { "x-installer-token": "installer" })).json()) as Array<
        { desired: string }
      >
    expect(await installer()).toHaveLength(1)
    const again = await t.call("POST", "/api/plugins/hosted-kb/grant", "carol", {
      entryHash: (await t.plugin()).hash,
      tools: ["hosted-kb.search"],
      reason: "now hosted"
    })
    expect(again.status).toBe(409)
    await t.json("DELETE", "/api/plugins/hosted-kb/grant", "carol")
    expect(await installer()).toEqual([expect.objectContaining({ desired: "removed" })])
  })

  it("is part of a job's release: removing its grant stops the job's schedule at once", async () => {
    const t = await setup()
    await t.bindKey()
    await t.grant()
    await t.registerKb()
    expect((await t.admit("kb-nightly")).status).toBe(200)
    expect((await t.job("kb-nightly")).admission).toMatchObject({
      status: "admitted",
      versions: { integrations: { "hosted-kb": (await t.plugin()).hash } }
    })
    expect(await t.scheduled()).toEqual(["kb-nightly"])
    await t.json("DELETE", "/api/plugins/hosted-kb/grant", "carol")
    expect((await t.job("kb-nightly")).admission.status).toBe("stale")
    expect(await t.scheduled()).toEqual([])
  })

  it("is called with the key the manager admitted: binding another makes the admission stale", async () => {
    const t = await setup()
    await t.bindKey()
    await t.grant()
    await t.registerKb()
    expect((await t.admit("kb-nightly")).status).toBe(200)
    // A job that reads no hosted server is not concerned.
    await t.register()
    expect((await t.admit()).status).toBe(200)
    await t.bindKey("hosted-kb-acme-next")
    expect((await t.job("kb-nightly")).admission.status).toBe("stale")
    expect((await t.job()).admission.status).toBe("admitted")
    // The stale job's schedule is gone; the other job is by hand, so it has none to keep.
    expect(await t.scheduled()).toEqual([])
  })

  it("does not offer a tool another source offers", async () => {
    const t = await setup()
    await t.bindKey()
    await Effect.runPromise(t.store.insertIntegration({
      tenant: tenantId("acme"),
      id: "articles",
      title: "Articles",
      baseUrl: "https://articles.example",
      tools: [{
        name: "hosted-kb.search",
        operationId: "search",
        path: "/search",
        description: "Search",
        classification: "public",
        capability: "articles.read",
        parameters: []
      }],
      createdBy: "carol",
      createdAt: "2026-12-14T10:00:00.000Z"
    }))
    const response = await t.call("POST", "/api/plugins/hosted-kb/grant", "carol", {
      entryHash: (await t.plugin()).hash,
      tools: ["hosted-kb.search"],
      reason: "support searches it"
    })
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ error: "hosted-kb.search is offered by api articles already" })
  })

  it("counts while it is being installed, not once it failed", async () => {
    const t = await setup()
    const offered = async () =>
      ((await t.json("GET", "/api/definitions", "carol")) as DefinitionsView).tools.some((x) =>
        x.name === "hosted-kb.search"
      )
    const hash = (await t.plugin()).hash
    const put = (phase: "pending" | "installing" | "failed") =>
      Effect.runPromise(t.store.putGrant({
        tenant: tenantId("acme"),
        serverId: "hosted-kb",
        entryHash: hash,
        tools: ["hosted-kb.search"],
        reason: "r",
        grantedBy: "carol",
        grantedAt: "2026-12-14T10:00:00.000Z",
        desired: "installed",
        revision: 1,
        phase,
        steps: [],
        updatedAt: "2026-12-14T10:00:00.000Z"
      }))
    await put("installing")
    expect(await offered()).toBe(true)
    await put("failed")
    expect(await offered()).toBe(false)
  })

  it("cannot be granted before its key is bound", async () => {
    const t = await setup()
    const response = await t.call("POST", "/api/plugins/hosted-kb/grant", "carol", {
      entryHash: (await t.plugin()).hash,
      tools: ["hosted-kb.search"],
      reason: "support searches it"
    })
    expect(response.status).toBe(400)
  })
})
