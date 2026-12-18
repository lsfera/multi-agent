import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import { freshStore } from "./support/store"

// A worker's credential belongs to one tenant: what it reports or reads is that tenant's.
const setup = async () => {
  const { store } = await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: temporal.controller,
    ingestTokens: { acme: "acme-token", globex: "globex-token" }
  })
  const post = (path: string, token: string, body: unknown) =>
    app.request(`/internal${path}`, {
      method: "POST",
      headers: { "x-ingest-token": token, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
  const get = (path: string, token: string) => app.request(`/internal${path}`, { headers: { "x-ingest-token": token } })
  return { store, post, get }
}

const run = (over: Record<string, unknown> = {}) => ({
  id: "run-1",
  tenant: "acme",
  agentId: "a",
  status: "running",
  startedAt: "2026-12-15T10:00:00.000Z",
  requester: "dave",
  summary: {},
  ...over
})

describe("an ingest credential is tied to a tenant", () => {
  it("takes its own tenant's reports and refuses another's", async () => {
    const t = await setup()
    expect((await t.post("/runs", "acme-token", run())).status).toBe(200)
    expect((await Effect_run(t.store.getRun(runId("run-1"))))?.tenant).toBe("acme")
    // globex's worker names acme's tenant: refused, nothing written
    expect((await t.post("/runs", "globex-token", run({ id: "run-2" }))).status).toBe(403)
    expect(await Effect_run(t.store.getRun(runId("run-2")))).toBeUndefined()
    // and cannot register an agent, or approve, for acme
    expect((await t.post("/agents", "globex-token", { tenant: "acme", id: "x" })).status).toBe(403)
    const approval = { id: "ap-1", runId: "run-1", tenant: "acme", requester: "dave", amount: 5, status: "pending" }
    expect((await t.post("/approvals", "globex-token", approval)).status).toBe(403)
    expect((await t.post("/approvals", "acme-token", approval)).status).toBe(200)
  })

  it("refuses record and audit entries of another tenant's run, and of a run no one reported", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run())
    const audit = { runId: "run-1", ts: "2026-12-15T10:00:01.000Z", step: "x", outcome: "y" }
    expect((await t.post("/audit", "acme-token", audit)).status).toBe(200)
    expect((await t.post("/audit", "globex-token", audit)).status).toBe(403)
    expect((await t.post("/audit", "acme-token", { ...audit, runId: "nobody-reported-this" })).status).toBe(403)
    const event = {
      id: "e1",
      runId: "run-1",
      ts: "2026-12-15T10:00:01.000Z",
      attempt: 1,
      kind: "input",
      agentId: "a",
      requester: "dave",
      input: {}
    }
    expect((await t.post("/events", "globex-token", event)).status).toBe(403)
    expect(await Effect_run(t.store.listAudit(runId("run-1")))).toHaveLength(1)
  })

  it("reads only its own tenant's limits, grants, integrations, databases, definitions and bindings", async () => {
    const t = await setup()
    for (const path of ["limits", "plugins/grants", "integrations", "databases", "definitions/agents"]) {
      expect((await t.get(`/${path}?tenant=acme`, "acme-token")).status, path).toBe(200)
      expect((await t.get(`/${path}?tenant=acme`, "globex-token")).status, path).toBe(403)
    }
    const slot = { tenant: "acme", slot: "llm.openai.apiKey" }
    expect((await t.post("/bindings/resolve", "globex-token", slot)).status).toBe(403)
    expect((await t.post("/bindings/resolve", "acme-token", slot)).status).toBe(200)
  })

  it("knows no other credential", async () => {
    const t = await setup()
    for (const token of ["", "dev-ingest", "globex"]) {
      expect((await t.get("/limits?tenant=acme", token)).status, token).toBe(403)
    }
  })
})

describe("a run's status only moves forward, in its own tenant", () => {
  const status = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await Effect_run(t.store.getRun(runId("run-1"))))?.status

  it("keeps an ended run ended, and takes the same last report again", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run())
    await t.post("/runs", "acme-token", run({ status: "succeeded", outcome: "succeeded" }))
    // a late report from an earlier step, or a retry of one, does not reopen it
    expect((await t.post("/runs", "acme-token", run({ status: "running" }))).status).toBe(200)
    expect(await status(t)).toBe("succeeded")
    expect((await t.post("/runs", "acme-token", run({ status: "failed", outcome: "denied" }))).status).toBe(200)
    expect((await Effect_run(t.store.getRun(runId("run-1"))))?.outcome).toBe("succeeded")
    // the same last report sent again changes nothing and is not an error
    expect((await t.post("/runs", "acme-token", run({ status: "succeeded", outcome: "succeeded" }))).status).toBe(200)
    expect(await status(t)).toBe("succeeded")
  })

  it("moves while it is under way, and keeps who asked and the trial flag from its first report", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run({ trial: true }))
    await t.post("/runs", "acme-token", run({ status: "waiting_approval", requester: "mallory", trial: false }))
    const now = await Effect_run(t.store.getRun(runId("run-1")))
    expect(now).toMatchObject({ status: "waiting_approval", requester: "dave", trial: true, tenant: "acme" })
  })

  it("never moves a run id to another tenant", async () => {
    const { store: unscoped } = await freshStore()
    await Effect_run(unscoped.upsertRun({ ...run(), id: runId("run-1"), tenant: tenantId("acme") } as never))
    const moved = await Effect_run(
      unscoped.upsertRun({ ...run({ tenant: "globex" }), id: runId("run-1"), tenant: tenantId("globex") } as never)
    )
    expect(moved).toBe(false)
    expect((await Effect_run(unscoped.getRun(runId("run-1"))))?.tenant).toBe("acme")
  })
})

import { Effect } from "effect"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
function Effect_run<A>(e: Effect.Effect<A, unknown> | Promise<A>): Promise<A> {
  return Effect.isEffect(e) ? Effect.runPromise(e as Effect.Effect<A, unknown>) : (e as Promise<A>)
}
