import { startPostgres } from "@agent-platform/testing"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import {
  type Agent,
  type ApiIntegration,
  type Approval,
  MemoryStore,
  poolQueryable,
  PostgresStore,
  type Run,
  type Store
} from "../src/index"

// The same contract runs against every adapter: memory, and Postgres on a real server started for these tests.
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})

const adapters: Array<[string, () => Promise<{ store: Store; sql?: (q: string) => Promise<unknown> }>]> = [
  ["memory", async () => ({ store: new MemoryStore() })],
  ["postgres", async () => {
    // A database of its own, so no test sees another's rows.
    const pool = new pg.Pool({ connectionString: await postgres.database() })
    pools.push(pool)
    const store = new PostgresStore(poolQueryable(pool))
    await run(store.ensureSchema())
    return { store, sql: (q) => pool.query(q) }
  }]
]

describe.each(adapters)("Store contract: %s", (_, make) => {
  const id = () => randomUUID()
  const mkRun = (tenant: string, over: Partial<Run> = {}): Run => ({
    id: id(),
    tenant,
    agentId: "refund-agent",
    status: "running",
    startedAt: "2026-12-12T10:00:00.000Z",
    requester: "dave",
    summary: { orderId: "o-1", amount: 45.5 },
    ...over
  })
  const mkApproval = (tenant: string, over: Partial<Approval> = {}): Approval => ({
    id: id(),
    runId: id(),
    tenant,
    requester: "dave",
    amount: 45.5,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund",
    summary: { orderId: "o-1", amount: 45.5 },
    ...over
  })

  it("saves console agents per tenant, and a console job id once across tenants", async () => {
    const { store } = await make()
    const tenant = id(), other = id(), name = id()
    const agent = {
      tenant,
      id: "helper",
      spec: {
        id: "helper",
        name: "Helper",
        description: "",
        riskTier: "standard",
        instructions: "Help.",
        tools: ["a.b"],
        output: {},
        limits: { maxSteps: 1, approvalTimeoutMs: 1 },
        model: { id: "m" }
      },
      createdBy: "carol",
      createdAt: "2026-12-13T10:00:00.000Z"
    }
    expect(await run(store.insertAgentDefinition(agent))).toBe(true)
    expect(await run(store.insertAgentDefinition(agent))).toBe(false)
    expect(await run(store.insertAgentDefinition({ ...agent, tenant: other }))).toBe(true)
    expect(await run(store.listAgentDefinitions(tenant))).toEqual([agent])
    await run(store.deleteAgentDefinition(tenant, "helper"))
    expect(await run(store.listAgentDefinitions(tenant))).toEqual([])
    expect(await run(store.listAgentDefinitions(other))).toHaveLength(1)

    const job = {
      tenant,
      id: name,
      job: { id: name, tenant, name: "J", agentId: "helper", input: { q: "x" }, manual: true },
      createdBy: "carol",
      createdAt: "2026-12-13T10:00:00.000Z"
    }
    expect(await run(store.insertJobDefinition(job))).toBe(true)
    expect(await run(store.insertJobDefinition({ ...job, tenant: other }))).toBe(false)
    expect(await run(store.listJobDefinitions(tenant))).toEqual([job])
    expect((await run(store.listAllJobDefinitions())).map((d) => d.id)).toContain(name)
    await run(store.deleteJobDefinition(other, name)) // another tenant's: nothing happens
    expect(await run(store.listJobDefinitions(tenant))).toHaveLength(1)
    await run(store.deleteJobDefinition(tenant, name))
    expect(await run(store.listJobDefinitions(tenant))).toEqual([])
  })

  it("saves an API integration once per tenant and id", async () => {
    const { store } = await make()
    const tenant = id(), other = id()
    const saved: ApiIntegration = {
      tenant,
      id: "parcels",
      title: "Parcels",
      baseUrl: "https://api.parcels.example",
      subscription: { header: "x-key", secret: "api-parcels" },
      tools: [],
      createdBy: "carol",
      createdAt: "2026-12-13T10:00:00.000Z"
    }
    expect(await run(store.insertIntegration(saved))).toBe(true)
    expect(await run(store.insertIntegration({ ...saved, baseUrl: "https://elsewhere.example" }))).toBe(false)
    expect(await run(store.insertIntegration({ ...saved, tenant: other }))).toBe(true)
    expect(await run(store.listIntegrations(tenant))).toEqual([saved])
    await run(store.deleteIntegration(tenant, "parcels"))
    expect(await run(store.listIntegrations(tenant))).toEqual([])
    expect(await run(store.listIntegrations(other))).toHaveLength(1)
  })

  it("round-trips runs, keeps tenants apart and orders newest first", async () => {
    const { store } = await make()
    const t = id(), other = id()
    const older = mkRun(t, { startedAt: "2026-12-12T09:00:00.000Z" })
    const newer = mkRun(t, { startedAt: "2026-12-12T11:00:00.000Z" })
    await run(store.upsertRun(older))
    await run(store.upsertRun(newer))
    await run(store.upsertRun(mkRun(other)))
    expect((await run(store.listRuns(t))).map((r) => r.id)).toEqual([newer.id, older.id])
    expect(await run(store.getRun(newer.id))).toEqual(newer)
    expect(await run(store.getRun(id()))).toBeUndefined()
    await run(store.upsertRun({ ...newer, status: "succeeded", outcome: "refunded" }))
    expect(await run(store.getRun(newer.id))).toMatchObject({
      status: "succeeded",
      outcome: "refunded",
      startedAt: newer.startedAt
    })
  })

  it("appends audit entries in order per run", async () => {
    const { store } = await make()
    const runId = id()
    for (const step of ["a", "b", "c"]) {
      await run(store.appendAudit({ runId, ts: "2026-12-12T10:00:00.000Z", step, outcome: "ok" }))
    }
    expect((await run(store.listAudit(runId))).map((e) => e.step)).toEqual(["a", "b", "c"])
    expect(await run(store.listAudit(id()))).toEqual([])
  })

  it("inserts an approval once and never reopens a decided one", async () => {
    const { store } = await make()
    const a = mkApproval(id())
    expect(await run(store.insertApprovalIfAbsent(a))).toBe(true)
    expect(await run(store.getApproval(a.id))).toEqual(a)
    expect(
      await run(
        store.decideApproval({
          ...a,
          status: "approved",
          decidedBy: "alice",
          decidedAt: "2026-12-12T10:05:00.000Z",
          reason: "ok"
        })
      )
    ).toBe(true)
    expect(await run(store.insertApprovalIfAbsent(a))).toBe(false)
    expect(await run(store.getApproval(a.id))).toMatchObject({ status: "approved", decidedBy: "alice", reason: "ok" })
  })

  it("lets exactly one of two concurrent deciders win", async () => {
    const { store } = await make()
    const a = mkApproval(id())
    await run(store.insertApprovalIfAbsent(a))
    const decide = (by: string, status: "approved" | "rejected") =>
      run(store.decideApproval({ ...a, status, decidedBy: by, decidedAt: "2026-12-12T10:05:00.000Z" }))
    const results = await Promise.all([decide("alice", "approved"), decide("erin", "rejected")])
    expect(results.filter(Boolean)).toHaveLength(1)
    const final = await run(store.getApproval(a.id))
    expect(final?.decidedBy).toBe(results[0] ? "alice" : "erin")
  })

  it("filters approvals by tenant and status", async () => {
    const { store } = await make()
    const t = id()
    const pending = mkApproval(t),
      done = mkApproval(t, { status: "approved", decidedBy: "alice", decidedAt: "2026-12-12T10:05:00.000Z" })
    await run(store.insertApprovalIfAbsent(pending))
    await run(store.insertApprovalIfAbsent(done))
    await run(store.insertApprovalIfAbsent(mkApproval(id())))
    expect((await run(store.listApprovals(t))).map((a) => a.id).sort()).toEqual([pending.id, done.id].sort())
    expect((await run(store.listApprovals(t, "pending"))).map((a) => a.id)).toEqual([pending.id])
  })

  it("lists the approvals of one run", async () => {
    const { store } = await make()
    const t = id(), runId = id()
    const first = mkApproval(t, { runId }), second = mkApproval(t, { runId })
    await run(store.insertApprovalIfAbsent(first))
    await run(store.insertApprovalIfAbsent(second))
    await run(store.insertApprovalIfAbsent(mkApproval(t)))
    expect((await run(store.listRunApprovals(runId))).map((a) => a.id).sort()).toEqual([first.id, second.id].sort())
  })

  it("stores job admissions per tenant, replaces on re-admit, and deletes", async () => {
    const { store } = await make()
    const t = id(), other = id()
    const admission = {
      tenant: t,
      jobId: "j1",
      definitionHash: "sha256:a",
      agentSpecHash: "sha256:s",
      release: "sha256:r",
      integrationVersions: { stock: "sha256:v" },
      grants: { view: ["operator" as const], edit: [], run: ["operator" as const] },
      waivedTools: ["payments.refund"],
      approvedBy: "mia",
      approvedAt: "2026-12-12T10:00:00.000Z"
    }
    await run(store.putAdmission(admission))
    await run(store.putAdmission({ ...admission, tenant: other, approvedBy: "zed" }))
    expect(await run(store.listAdmissions(t))).toEqual([admission])
    const renewed = { ...admission, definitionHash: "sha256:b", agentSpecHash: undefined, release: "sha256:n" }
    await run(store.putAdmission(renewed))
    expect(await run(store.listAdmissions(t))).toEqual([renewed])
    await run(store.deleteAdmission(t, "j1"))
    expect(await run(store.listAdmissions(t))).toEqual([])
    expect(await run(store.listAdmissions(other))).toHaveLength(1)
  })

  it("sets, replaces and removes a binding per scope and slot, per tenant", async () => {
    const { store } = await make()
    const t = id(), other = id()
    const binding = {
      tenant: t,
      level: "job" as const,
      scopeId: "j1",
      slot: "llm.anthropic.apiKey",
      secret: "llm-a",
      allowOverride: true,
      setBy: "mia",
      setAt: "2026-12-12T10:00:00.000Z"
    }
    await run(store.putBinding(binding))
    await run(store.putBinding({ ...binding, tenant: other }))
    await run(store.putBinding({ ...binding, secret: "llm-b", allowOverride: false }))
    expect(await run(store.listBindings(t))).toEqual([{ ...binding, secret: "llm-b", allowOverride: false }])
    await run(store.deleteBinding(binding))
    expect(await run(store.listBindings(t))).toEqual([])
    expect(await run(store.listBindings(other))).toHaveLength(1)
  })

  it("writes a grant's progress only while no newer decision replaced it", async () => {
    const { store } = await make()
    const t = id()
    const grant = {
      tenant: t,
      serverId: "s",
      entryHash: "sha256:a",
      tools: ["kb.search"],
      reason: "r",
      grantedBy: "carol",
      grantedAt: "2026-12-13T00:00:00.000Z",
      desired: "installed" as const,
      revision: 1,
      phase: "pending" as const,
      steps: [],
      updatedAt: "2026-12-13T00:00:00.000Z"
    }
    const mine = async () => (await run(store.listGrants())).filter((g) => g.tenant === t)
    await run(store.putGrant(grant))
    await run(store.putGrant({ ...grant, revision: 2, desired: "removed" }))
    expect(await run(store.updateGrant({ ...grant, phase: "ready" }))).toBe(false)
    await run(store.deleteGrant(grant))
    expect(await mine()).toEqual([{ ...grant, revision: 2, desired: "removed" }])
    expect(await run(store.updateGrant({ ...grant, revision: 2, phase: "failed" }))).toBe(true)
    await run(store.deleteGrant({ ...grant, revision: 2 }))
    expect(await mine()).toEqual([])
  })

  it("replaces an agent on upsert and defaults separation of duties to ON", async () => {
    const { store } = await make()
    const t = id()
    const agent: Agent = {
      id: "refund-agent",
      tenant: t,
      name: "Refund",
      description: "d",
      riskTier: "standard",
      capabilities: ["x"],
      tools: [],
      limits: { maxSteps: 6, approvalTimeoutMs: 1000 }
    }
    await run(store.upsertAgent(agent))
    await run(store.upsertAgent({ ...agent, name: "Refund v2" }))
    expect(await run(store.listAgents(t))).toEqual([{ ...agent, name: "Refund v2" }])
    expect(await run(store.getSettings(t))).toEqual({ tenant: t, separationOfDuties: true })
    await run(store.putSettings({ tenant: t, separationOfDuties: false }))
    expect(await run(store.getSettings(t))).toEqual({ tenant: t, separationOfDuties: false })
  })
})

describe.each(adapters)("Definition versions: %s", (_, make) => {
  it("writes a version once, lists a name newest first, and keeps tenants apart", async () => {
    const { store } = await make()
    const tenant = randomUUID()
    const version = (hash: string, createdAt: string, content: unknown) => ({
      tenant,
      kind: "agent" as const,
      hash,
      name: "helper",
      content,
      createdBy: "carol",
      createdAt
    })
    const one = version("sha256:one", "2026-12-12T10:00:00.000Z", { id: "helper", tools: ["a.b"], n: 1 })
    const two = version("sha256:two", "2026-12-12T11:00:00.000Z", { id: "helper" })
    expect(await run(store.insertVersion(one))).toBe(true)
    expect(await run(store.insertVersion({ ...one, content: { id: "other" }, createdBy: "zed" }))).toBe(false)
    expect(await run(store.insertVersion(two))).toBe(true)
    expect(await run(store.getVersion(tenant, "agent", "sha256:one"))).toEqual(one)
    expect(await run(store.getVersion(tenant, "job", "sha256:one"))).toBeUndefined()
    expect(await run(store.getVersion(randomUUID(), "agent", "sha256:one"))).toBeUndefined()
    expect(await run(store.listVersions(tenant, "agent", "helper"))).toEqual([two, one])
    expect(await run(store.listVersions(randomUUID(), "agent", "helper"))).toEqual([])
  })
})

describe.each(adapters.filter(([n]) => n.startsWith("postgres")))("Version immutability: %s", (_, make) => {
  it("rejects UPDATE, DELETE and TRUNCATE at the database", async () => {
    const { store, sql } = await make()
    await run(store.insertVersion({
      tenant: randomUUID(),
      kind: "agent",
      hash: "sha256:one",
      name: "helper",
      content: {},
      createdBy: "carol",
      createdAt: "2026-12-12T10:00:00.000Z"
    }))
    await expect(sql!("UPDATE definition_versions SET name = 'x'")).rejects.toThrow(/immutable/)
    await expect(sql!("DELETE FROM definition_versions")).rejects.toThrow(/immutable/)
    await expect(sql!("TRUNCATE definition_versions")).rejects.toThrow(/immutable/)
  })
})

describe.each(adapters.filter(([n]) => n.startsWith("postgres")))("Audit immutability: %s", (_, make) => {
  it("rejects UPDATE, DELETE and TRUNCATE at the database", async () => {
    const { store, sql } = await make()
    await run(store.appendAudit({ runId: randomUUID(), ts: "2026-12-12T10:00:00.000Z", step: "s", outcome: "ok" }))
    await expect(sql!("UPDATE audit SET outcome = 'x'")).rejects.toThrow(/append-only/)
    await expect(sql!("DELETE FROM audit")).rejects.toThrow(/append-only/)
    await expect(sql!("TRUNCATE audit")).rejects.toThrow(/append-only/)
  })
})
