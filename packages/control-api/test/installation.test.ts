import { CedarLive } from "@agent-platform/cedar"
import { InstallationNowSchema, InstallationSchema, MeSchema, roleNames } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { afterAll, describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, type Run } from "../src"
import { type ConsoleAction, isAllowed, type ResourceRef, theInstallation } from "../src/domain/authz"
import { approvalId, jobId, runId, tenantId } from "../src/domain/ids"
import { machinesOf } from "../src/domain/installs"
import { manualRunId } from "../src/domain/run-ids"
import { noScopes } from "../src/domain/scopes"
import type { User } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// The one thing that reaches over tenants: numbers for each, for those who run the platform.

const go = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const [acme, globex] = [tenantId("acme"), tenantId("globex")]

describe("whoever runs the platform", () => {
  /** Every role there is, in a tenant, and runs the platform too: the most that a person can be. */
  const most: User = { id: "mo", tenant: acme, roles: [...roleNames], displayName: "Mo", installation: true }
  /** Everything of a tenant's, as open to a person as it can be. */
  const thingsOf = (tenant: string): ReadonlyArray<ResourceRef> => {
    const roles = [...roleNames]
    return [
      { type: "Approval", id: "a", tenant, requester: "someone", amount: 1 },
      { type: "Run", id: "r", tenant, requester: most.id },
      { type: "Settings", id: tenant, tenant },
      { type: "Job", id: "j", tenant, job: { admitted: true, view: roles, edit: roles, run: roles } },
      ...["tenant", "team", "job"].map((level): ResourceRef => ({
        type: "ConfigScope",
        id: level,
        tenant,
        scope: { level, overrideAllowed: true }
      })),
      { type: "Plugin", id: "p", tenant },
      { type: "Integration", id: "i", tenant },
      { type: "Definition", id: "d", tenant },
      { type: "Peer", id: "e", tenant }
    ]
  }
  // A new action has to be named here, or this does not compile.
  const actions: Readonly<Record<Exclude<ConsoleAction, "installation/read">, true>> = {
    "approvals/read": true,
    "approvals/decide": true,
    "runs/read": true,
    "runs/kill": true,
    "runs/reply": true,
    "dashboard/read": true,
    "agents/read": true,
    "agents/try": true,
    "tests/read": true,
    "tests/write": true,
    "tests/run": true,
    "settings/read": true,
    "settings/write": true,
    "jobs/read": true,
    "jobs/run": true,
    "jobs/pause": true,
    "jobs/admit": true,
    "jobs/waive": true,
    "jobs/test": true,
    "config/read": true,
    "config/write": true,
    "config/override": true,
    "plugins/read": true,
    "plugins/grant": true,
    "plugins/try": true,
    "integrations/read": true,
    "integrations/write": true,
    "integrations/try": true,
    "definitions/read": true,
    "definitions/write": true,
    "peers/read": true,
    "peers/write": true
  }
  const may = (user: User, action: ConsoleAction, on: Parameters<typeof isAllowed>[2]) =>
    go(
      isAllowed(user, action, on).pipe(
        // An action that is not for this kind of thing.
        Effect.orElseSucceed(() => undefined),
        Effect.provide(CedarLive)
      )
    )

  it.each(Object.keys(actions) as ConsoleAction[])("does not get %s in another tenant by it", async (action) => {
    const [own, others] = await Promise.all(
      [acme, globex].map((t) => Promise.all(thingsOf(t).map((r) => may(most, action, r))))
    )
    // It would be allowed at home, so what refuses it elsewhere is the tenant.
    expect(own).toContain(true)
    expect(others).toContain(false)
    expect(others).not.toContain(true)
  })

  it("reads the installation's numbers, and nobody else does, whatever their roles", async () => {
    expect(await may(most, "installation/read", theInstallation)).toBe(true)
    expect(await may({ ...most, roles: [] }, "installation/read", theInstallation)).toBe(true)
    const { installation: _, ...person } = most
    expect(await may(person, "installation/read", theInstallation)).toBe(false)
    expect(await may({ ...most, installation: false }, "installation/read", theInstallation)).toBe(false)
  })
})

it("a machine is one line, heard when it last spoke of any of its tenants", () => {
  const host = (name: string, tenant: typeof acme, unheardMs: number) => ({
    host: name,
    tenant,
    unheardMs,
    servers: {}
  })
  expect(machinesOf([
    host("b", acme, 70_000),
    host("a", acme, 90_000),
    host("a", globex, 2_000)
  ])).toEqual([
    { id: "a", tenants: 2, unheardMs: 2_000, away: false },
    { id: "b", tenants: 1, unheardMs: 70_000, away: true }
  ])
})

describe("the installation's dashboard", async () => {
  const temporal = await freshTemporal()
  const auth = new DevAuthenticator("test", demoUsers)
  const { pool, store } = await freshStore()
  const tenant = { teams: [], secrets: [] }
  const app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: temporal.controller,
    ingestToken: "ingest",
    scopes: {
      ...noScopes,
      tenants: {
        acme: { ...tenant, concurrentRuns: 3, approvalsChannel: "secret-channel" },
        globex: { ...tenant, pool: "large" },
        quiet: { ...tenant, approvalsChannel: "secret-other" }
      }
    }
  })
  afterAll(() => app.dispose())
  const get = async (who: string, path: string) => {
    const res = await app.request(`/api${path}`, {
      headers: { authorization: `Bearer ${auth.issue(who, Date.now())}` }
    })
    return { status: res.status, body: await res.json() as unknown }
  }
  const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
  const run = (id: string, over: Partial<Run>): Run => ({
    id: runId(id),
    tenant: acme,
    agentId: "secret-agent",
    status: "running",
    startedAt: ago(60),
    requester: "dave",
    summary: { of: "secret-summary" },
    ...over
  })
  const invoices = manualRunId(jobId("secret-job"), "00000000-0000-4000-8000-000000000001")

  it("adds up every tenant's runs, and says what each is doing, with no name but the tenants'", async () => {
    const ended = { status: "succeeded", outcome: "succeeded", startedAt: ago(3600) } as const
    const team = runId("team")
    for (
      const r of [
        run(invoices, ended),
        run("team", {}),
        run("team.1.0", { parent: team }),
        run("late", { status: "queued", startedAt: ago(30) }),
        run("other", { ...ended, tenant: globex }),
        run("others", { ...ended, tenant: globex }),
        run("ask", { tenant: globex, status: "waiting_input" }),
        // The settings no longer name it.
        run("left", { tenant: tenantId("gone") })
      ]
    ) await go(store.upsertRun(r))
    await go(store.countRun(runId(invoices), {
      usage: [{ provider: "secret-provider", model: "secret-model", calls: 1, inputTokens: 40, outputTokens: 4 }],
      asked: []
    }))
    for (const t of [acme, globex]) {
      await go(
        store.putToolHost({ tenant: t, host: "host-a", servers: { kb: { revision: 1, phase: "ready", steps: [] } } })
      )
    }
    await go(store.setMove(undefined, { tenant: globex, state: "paused", since: ago(5), to: "https://secret.example" }))

    const past = await get("olga", "/installation?period=7d&zone=Europe%2FRome")
    expect(past.status).toBe(200)
    const d = Schema.decodeUnknownSync(InstallationSchema)(past.body)
    expect(d).toMatchObject({ period: "7d", step: "day", total: { inputTokens: 40, outputTokens: 4 } })
    expect(d.slots).toHaveLength(7)
    expect(d.tenants.map(({ ends, id, inputTokens }) => ({ id, ends, inputTokens }))).toEqual([
      { id: "acme", ends: { succeeded: 1, open: 2 }, inputTokens: 40 },
      { id: "globex", ends: { succeeded: 2, open: 1 }, inputTokens: 0 },
      { id: "gone", ends: { open: 1 }, inputTokens: 0 },
      { id: "quiet", ends: {}, inputTokens: 0 }
    ])

    const now = await get("olga", "/installation/now")
    expect(now.status).toBe(200)
    const n = Schema.decodeUnknownSync(InstallationNowSchema)(now.body)
    const nothing = { atWork: 0, queued: 0, waitingApproval: 0, waitingInput: 0 }
    expect(n).toEqual({
      total: { atWork: 2, queued: 1, waitingApproval: 0, waitingInput: 1, queuedSince: expect.any(String) },
      tenants: [
        { ...nothing, id: "acme", pool: "shared", limit: 3, atWork: 1, queued: 1, queuedSince: expect.any(String) },
        { ...nothing, id: "globex", pool: "large", waitingInput: 1 },
        { ...nothing, id: "gone", atWork: 1 },
        { ...nothing, id: "quiet", pool: "shared" }
      ],
      // What its machines have to do: a team's lead and its member, and the run that no worker has taken up yet.
      pools: [{ id: "large", tenants: 1 }, { id: "shared", tenants: 2, busiest: { id: "acme", atWork: 3 } }],
      machines: [{ id: "host-a", tenants: 2, heardAt: expect.any(String), away: false }],
      moves: [{ id: "globex", state: "paused", since: expect.any(String) }],
      undelivered: 0
    })
    expect(Math.abs(Date.parse(n.machines[0]!.heardAt) - Date.now())).toBeLessThan(60_000)

    // The whole of both answers, not only what the schemas read of them.
    expect(JSON.stringify([past.body, now.body])).not.toMatch(/secret|dave|team|kb|late/)
    await pool.query("DELETE FROM tenant_moves")
  })

  it("counts events that could not be delivered", async () => {
    await pool.query(
      "INSERT INTO outbox (id, tenant, doc, attempts) VALUES ('stuck', 'acme', '{}', 1000000)"
    )
    expect((await get("olga", "/installation/now")).body).toMatchObject({ undelivered: 1 })
    await pool.query("DELETE FROM outbox")
  })

  it("counts the approvals that a tenant's chat channel could not be told of", async () => {
    const ask = (id: string, of: typeof acme) =>
      go(store.insertApprovalIfAbsent({
        id: approvalId(`appr-${id}-1`),
        runId: runId(id),
        tenant: of,
        requester: "dave",
        amount: 5,
        status: "pending",
        tool: "secret.tool",
        summary: {}
      }))
    await ask("untold", acme)
    await ask("untold-too", acme)
    await ask("elsewhere", globex) // has no channel
    // Just asked for: the next round tells of it.
    expect((await get("olga", "/installation/now")).body).not.toHaveProperty("channels")
    await pool.query("UPDATE approvals SET asked_at = now() - interval '5 minutes'")
    const { body } = await get("olga", "/installation/now")
    expect(body).toMatchObject({ channels: [{ id: "acme", untold: 2, since: expect.any(String) }] })
    expect(JSON.stringify(body)).not.toMatch(/secret|dave|untold-/)
    await pool.query("UPDATE approvals SET told_at = now()")
    expect((await get("olga", "/installation/now")).body).not.toHaveProperty("channels")
    await pool.query("DELETE FROM approvals")
  })

  it("is refused to everyone in a tenant, and to strangers", async () => {
    for (const path of ["/installation", "/installation/now"]) {
      for (const { id } of demoUsers.filter((u) => u.id !== "olga")) {
        expect((await get(id, path)).status, `${id} ${path}`).toBe(403)
      }
      expect((await app.request(`/api${path}`)).status).toBe(401)
    }
  })

  it("is all that whoever runs the platform sees: of a tenant's own things, nothing", async () => {
    const me = Schema.decodeUnknownSync(MeSchema)((await get("olga", "/me")).body)
    expect(me.user).toMatchObject({ id: "olga", tenant: "platform", roles: [], installation: true })
    for (const path of ["/runs", "/runs?open=yes"]) expect(await get("olga", path)).toEqual({ status: 200, body: [] })
    for (const path of [`/runs/${invoices}`, "/runs/ask", "/dashboard", "/dashboard/now", "/agents", "/packs"]) {
      expect([403, 404], path).toContain((await get("olga", path)).status)
    }
    // Asking for a tenant by name changes nothing.
    const asked = await get("olga", "/installation?period=7d&tenant=acme&job=secret-job&agent=secret-agent")
    expect((asked.body as { tenants: unknown[] }).tenants).toHaveLength(4)
  })

  it("says what is wrong with a question instead of answering another", async () => {
    expect(await get("olga", "/installation?period=8d")).toMatchObject({ status: 400 })
    expect(await get("olga", "/installation?zone=Rome%2FNowhere")).toMatchObject({ status: 400 })
  })
})
