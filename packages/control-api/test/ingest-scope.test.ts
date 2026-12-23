import { beforeAll, describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, type RunController } from "../src"
import { Unavailable } from "../src/domain/errors"
import { approvalId, jobId, runId, tenantId } from "../src/domain/ids"
import { freshStore } from "./support/store"

// A worker's credential belongs to one tenant: what it reports or reads is that tenant's.
const setup = async (controller: RunController = temporal.controller) => {
  const { store } = await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    ingestTokens: { acme: "acme-token", globex: "globex-token" }
  })
  const post = (path: string, token: string, body: unknown) =>
    app.request(`/internal${path}`, {
      method: "POST",
      headers: { "x-ingest-token": token, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
  const get = (path: string, token: string) => app.request(`/internal${path}`, { headers: { "x-ingest-token": token } })
  const decide = (who: string, id: string) =>
    app.request(`/api/approvals/${id}/decision`, {
      method: "POST",
      headers: { authorization: `Bearer ${devAuth.issue(who, Date.now())}`, "content-type": "application/json" },
      body: JSON.stringify({ approved: true })
    })
  return { store, post, get, decide }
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

/** A run is known to Temporal, on its tenant's queue, before its worker can report it. */
const begin = (id: string, tenant: string) =>
  Effect_run(
    temporal.controller.start(runId(id), { agentId: "a", tenant: tenantId(tenant), requester: "dave", input: {} })
  )
beforeAll(async () => {
  await begin("run-1", "acme")
  await begin("run-g", "globex")
})

describe("a run's first report", () => {
  it("is taken only from the tenant whose run it is, however well another guesses its id", async () => {
    const t = await setup()
    // Temporal names a schedule's runs by its job and the time, so anyone who knows both knows the id beforehand.
    const id = "job-acme-nightly-2026-12-24T08:00:00Z"
    const theirs = run({ id, tenant: "globex", requester: "zoe" })
    const known = () => Effect_run(t.store.getRun(runId(id)))
    // Before the run starts, and while it is under way but has not been reported.
    expect((await t.post("/runs", "globex-token", theirs)).status).toBe(403)
    await begin(id, "acme")
    expect((await t.post("/runs", "globex-token", theirs)).status).toBe(403)
    expect(await known()).toBeUndefined()
    expect((await t.post("/runs", "acme-token", run({ id }))).status).toBe(200)
    expect((await known())?.tenant).toBe("acme")
  })

  it("is taken for a run its schedule started", async () => {
    const t = await setup()
    const job = {
      id: jobId("acme-digest"),
      name: "Digest",
      tenant: tenantId("acme"),
      agentId: "a",
      input: {},
      manual: false,
      schedule: { every: "1d", overlap: "skip" as const }
    }
    await Effect_run(temporal.controller.syncSchedules([{ job, approvalWaivers: [], release: { id: "sha256:r" } }]))
    await temporal.probe.client.schedule.getHandle("job-acme-digest").trigger()
    let id: string | undefined
    await expect.poll(async () => {
      const { info } = await temporal.probe.client.schedule.getHandle("job-acme-digest").describe()
      const [last] = info.recentActions
      id = last?.action.type === "startWorkflow" ? last.action.workflow.workflowId : undefined
      return id
    }, { timeout: 20_000 }).toMatch(/^job-acme-digest-\d{4}-/)
    expect((await t.post("/runs", "globex-token", run({ id, tenant: "globex" }))).status).toBe(403)
    expect((await t.post("/runs", "acme-token", run({ id, requester: "schedule:acme-digest" }))).status).toBe(200)
  })

  it("waits while Temporal cannot say whose it is, and a run already known needs no asking", async () => {
    const down = { ...temporal.controller, isRunOf: () => Effect.fail(new Unavailable({ cause: "temporal is down" })) }
    const t = await setup(down)
    expect((await t.post("/runs", "acme-token", run())).status).toBe(500)
    expect(await Effect_run(t.store.getRun(runId("run-1")))).toBeUndefined()
    await Effect_run(t.store.upsertRun({ ...run(), id: runId("run-1"), tenant: tenantId("acme") } as never))
    expect((await t.post("/runs", "acme-token", run({ status: "succeeded", outcome: "succeeded" }))).status).toBe(200)
    expect((await Effect_run(t.store.getRun(runId("run-1"))))?.status).toBe("succeeded")
  })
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
    const approval = {
      id: "appr-run-1-1",
      runId: "run-1",
      tenant: "acme",
      requester: "dave",
      amount: 5,
      status: "pending"
    }
    expect((await t.post("/approvals", "globex-token", approval)).status).toBe(403)
    expect((await t.post("/approvals", "acme-token", approval)).status).toBe(200)
  })

  it("takes an approval only for a run of its own tenant, under that run's id", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run())
    await t.post("/runs", "globex-token", run({ id: "run-g", tenant: "globex", requester: "zoe" }))
    const planted = {
      id: "appr-run-1-1",
      runId: "run-1",
      tenant: "globex",
      requester: "zoe",
      amount: 1,
      status: "pending"
    }
    // globex's worker names its own tenant but acme's run, then its own run but the id acme's run will ask with
    expect((await t.post("/approvals", "globex-token", planted)).status).toBe(403)
    expect((await t.post("/approvals", "globex-token", { ...planted, runId: "run-g" })).status).toBe(400)
    expect((await t.post("/approvals", "globex-token", { ...planted, id: "appr-run-9-1", runId: "run-9" })).status)
      .toBe(403) // a run no one reported
    const asked = { ...planted, tenant: "acme", requester: "dave", amount: 900 }
    expect((await t.post("/approvals", "acme-token", asked)).status).toBe(200)
    expect((await t.post("/approvals", "acme-token", asked)).status).toBe(200) // a retry
    expect(await Effect_run(t.store.getApproval(approvalId("appr-run-1-1")))).toMatchObject({
      tenant: "acme",
      amount: 900
    })
  })

  it("does not take an approval already held by another tenant for its own, and lets nobody decide that one", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run())
    // As one planted before the check above was there.
    const planted = {
      id: approvalId("appr-run-1-1"),
      runId: runId("run-1"),
      tenant: tenantId("globex"),
      requester: "zoe",
      amount: 1,
      status: "pending" as const
    }
    await Effect_run(t.store.insertApprovalIfAbsent(planted))
    const asked = { ...planted, tenant: "acme", requester: "dave", amount: 900 }
    expect((await t.post("/approvals", "acme-token", asked)).status).toBe(409)
    expect((await t.decide("zed", "appr-run-1-1")).status).toBe(404)
    expect((await Effect_run(t.store.getApproval(planted.id)))?.status).toBe("pending")
  })

  it("refuses record and audit entries of another tenant's run, and of a run no one reported", async () => {
    const t = await setup()
    await t.post("/runs", "acme-token", run())
    const audit = { runId: "run-1", ts: "2026-12-15T10:00:01.000Z", step: "x", outcome: "y" }
    expect((await t.post("/audit", "acme-token", audit)).status).toBe(200)
    expect((await t.post("/audit", "globex-token", audit)).status).toBe(403)
    expect((await t.post("/audit", "acme-token", { ...audit, runId: "nobody-reported-this" })).status).toBe(403)
    // What is no run id is a bad request, not a fault here.
    expect((await t.post("/audit", "acme-token", { ...audit, runId: "" })).status).toBe(400)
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
