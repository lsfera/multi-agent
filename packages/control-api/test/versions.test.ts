import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator, type Job } from "../src"
import { tenantId } from "../src/domain/ids"
import { jobHash } from "../src/domain/jobs"
import type { IntegrationsView, JobView, VersionInfo } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const agent = (over: Record<string, unknown> = {}) => ({
  id: "stock-helper",
  name: "Stock helper",
  description: "Says what is out of stock",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" },
  ...over
})
const job = {
  id: "stock-daily",
  name: "Daily stock",
  agentId: "stock-helper",
  input: { question: "What is out?" },
  manual: true
}
const grants = { view: ["operator"], edit: [], run: ["operator"] }
const hashOf = (over: Record<string, unknown> = {}) => Effect.runPromise(Effect.map(decodeSpec(agent(over)), specHash))
const FULL = /^sha256:[0-9a-f]{64}$/

const setup = async (gitJobs: Job[] = []) => {
  const { store, pool } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const app = createApp({ store, auth: devAuth, devAuth, controller, jobs: gitJobs, ingestToken: "ingest" })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const worker = (path: string, body?: unknown) =>
    app.request(path, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const addIntegration = () =>
    call("POST", "/api/integrations", "carol", {
      id: "stock",
      baseUrl: "https://stock.example",
      document: {
        openapi: "3.0.0",
        info: { title: "Stock" },
        paths: { "/items": { get: { operationId: "listItems" } } }
      },
      operations: [{ id: "listItems", description: "Items", classification: "internal" }]
    })
  const integrations = async () =>
    ((await (await call("GET", "/api/integrations", "carol")).json()) as IntegrationsView).integrations
  const read = (kind: string, hash: string, user = "carol") =>
    call("GET", `/api/definitions/versions/${kind}/${hash}`, user)
  const content = async (kind: string, hash: string) =>
    ((await (await read(kind, hash)).json()) as { content: Record<string, unknown> }).content
  const history = async (kind: string, name: string) =>
    (await (await call("GET", `/api/definitions/versions/${kind}?name=${name}`, "carol")).json()) as VersionInfo[]
  const register = async (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => {
    const spec = await Effect.runPromise(decodeSpec(agent(over)))
    const served = Object.fromEntries((await integrations()).map((i) => [i.id, i.version]))
    return worker("/internal/agents", {
      integrations: served,
      tenant: "acme",
      id: spec.id,
      name: spec.name,
      description: spec.description,
      riskTier: spec.riskTier,
      specHash: specHash(spec),
      spec,
      tools: [{
        name: "stock.listItems",
        description: "Items",
        sideEffect: "read",
        classification: "internal",
        capability: "stock.read"
      }],
      limits: spec.limits,
      ...extra
    })
  }
  const listed = async () => (await (await call("GET", "/api/jobs", "mia")).json()) as JobView[]
  const admit = async (over: Record<string, unknown> = {}) =>
    call("POST", "/api/jobs/stock-daily/admit", "mia", { release: (await listed())[0]!.release, ...grants, ...over })
  return {
    store,
    pool,
    controller,
    probe,
    call,
    worker,
    addIntegration,
    integrations,
    read,
    content,
    history,
    register,
    listed,
    admit
  }
}

describe("immutable versions", () => {
  it("keeps what was saved under its hash, after the name is deleted and used again", async () => {
    const t = await setup()
    await t.addIntegration()
    expect((await t.call("POST", "/api/definitions/agents", "carol", agent())).status).toBe(200)
    expect((await t.call("POST", "/api/definitions/jobs", "carol", job)).status).toBe(200)
    const first = await hashOf()
    expect(first).toMatch(FULL)
    const definitions = await (await t.call("GET", "/api/definitions", "carol")).json() as {
      agents: Array<{ version: string }>
    }
    expect(definitions.agents[0]!.version).toBe(first)

    await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")
    await t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")
    expect((await t.content("agent", first)).instructions).toBe("Answer from the tools.")
    const saved = await Effect.runPromise(decodeJob({ ...job, tenant: "acme" }))
    expect(await t.content("job", jobHash(saved))).toMatchObject({ agentId: "stock-helper", input: job.input })

    const second = { instructions: "Answer in one word." }
    await t.call("POST", "/api/definitions/agents", "carol", agent(second))
    expect((await t.history("agent", "stock-helper")).map((v) => v.hash).sort())
      .toEqual([first, await hashOf(second)].sort())
  })

  it("does not count a refused save as a version", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.call("POST", "/api/definitions/agents", "carol", agent())
    const again = await t.call("POST", "/api/definitions/agents", "carol", agent({ instructions: "Other." }))
    expect(again.status).toBe(409)
    expect((await t.addIntegration()).status).toBe(409)
    expect(await t.history("agent", "stock-helper")).toHaveLength(1)
    expect(await t.history("integration", "stock")).toHaveLength(1)
  })

  it("versions an integration, and tells the worker which one it serves", async () => {
    const t = await setup()
    await t.addIntegration()
    const [saved] = await t.integrations()
    expect(saved!.version).toMatch(FULL)
    const forWorker = await (await t.worker("/internal/integrations?tenant=acme")).json() as Array<{ version: string }>
    expect(forWorker[0]!.version).toBe(saved!.version)
    await t.call("DELETE", "/api/integrations/stock", "carol")
    const content = await t.content("integration", saved!.version)
    expect(content).toMatchObject({ id: "stock", baseUrl: "https://stock.example" })
    expect(content).not.toHaveProperty("createdBy")
  })

  it("admits a release: the versions of the job, the agent and each API it reads", async () => {
    const git = await Effect.runPromise(decodeJob({ ...job, tenant: "acme" }))
    const t = await setup([git])
    await t.addIntegration()
    expect((await t.register()).status).toBe(200)
    expect((await t.admit()).status).toBe(200)

    const [listed] = await t.listed()
    const versions = listed!.admission.versions!
    const [integration] = await t.integrations()
    const parts = { job: jobHash(git), agent: await hashOf(), integrations: { stock: integration!.version } }
    expect(versions).toEqual({ release: listed!.release, ...parts })
    // One manifest under its own hash, listed under the job it was admitted for.
    expect(await t.content("release", versions.release!)).toEqual(parts)
    expect((await t.history("release", "stock-daily")).map((v) => v.hash)).toEqual([versions.release])
    // The job was never saved here: admitting it is what keeps the version that was approved.
    expect((await t.content("job", versions.job)).id).toBe("stock-daily")
    expect((await t.content("agent", versions.agent!)).instructions).toBe("Answer from the tools.")

    expect((await t.call("POST", "/api/jobs/stock-daily/run", "bob")).status).toBe(200)
    const { job: _, ...served } = parts
    expect((await t.probe.started())[0]).toMatchObject({ release: { id: versions.release, ...served } })
  })

  it("admits only once the worker serves the APIs as they are saved", async () => {
    const t = await setup([await Effect.runPromise(decodeJob({ ...job, tenant: "acme" }))])
    await t.addIntegration()
    for (const integrations of [{ stock: "sha256:older" }, {}]) {
      expect((await t.register({}, { integrations })).status).toBe(200)
      expect((await t.admit()).status).toBe(409)
    }
    expect(await t.history("release", "stock-daily")).toEqual([])
    await t.register()
    expect((await t.admit()).status).toBe(200)
  })

  it("keeps the spec a worker sends, apart from the agent, and refuses one that does not match its hash", async () => {
    const t = await setup()
    expect((await t.register()).status).toBe(200)
    expect((await t.content("agent", await hashOf())).id).toBe("stock-helper")
    expect((await Effect.runPromise(t.store.listAgents(tenantId("acme")))).find((a) => a.id === "stock-helper")).not
      .toHaveProperty("spec")

    const claimed = await t.register({ instructions: "Something else." }, { specHash: await hashOf(), name: "x" })
    expect(claimed.status).toBe(400)
    expect(await t.history("agent", "stock-helper")).toHaveLength(1)
  })

  it("is read by those who may read the definition, in their own tenant only", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.call("POST", "/api/definitions/agents", "carol", agent())
    const hash = await hashOf()
    for (const user of ["carol", "mia", "bob"]) expect((await t.read("agent", hash, user)).status).toBe(200)
    expect((await t.read("agent", hash, "alice")).status).toBe(403)
    const [integration] = await t.integrations()
    expect((await t.read("integration", integration!.version, "alice")).status).toBe(403)
    expect((await t.read("agent", hash, "zed")).status).toBe(404)
    expect((await t.read("secret", hash)).status).toBe(400)
  })

  it("does not hand out stored content that no longer matches its hash", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.call("POST", "/api/definitions/agents", "carol", agent())
    // The versions are append-only at the database; the test lifts that to damage one, as a faulty disk would.
    await t.pool.query("ALTER TABLE definition_versions DISABLE TRIGGER USER")
    await t.pool.query(
      `UPDATE definition_versions SET content = jsonb_set(content, '{instructions}', '"Changed underneath."') WHERE kind = 'agent'`
    )
    await t.pool.query("ALTER TABLE definition_versions ENABLE TRIGGER USER")
    expect((await t.read("agent", await hashOf())).status).toBe(500)
  })
})
