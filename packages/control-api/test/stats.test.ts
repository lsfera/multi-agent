import { DashboardNowSchema, DashboardSchema, type RunEvent } from "@agent-platform/contracts"
import { DateTime, Effect, Option, Schema } from "effect"
import { afterAll, describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, type Run, type Store } from "../src"
import { approvalId, jobId, runId, tenantId } from "../src/domain/ids"
import { manualRunId } from "../src/domain/run-ids"
import { noScopes } from "../src/domain/scopes"
import { boundsOf, goingOf, percentile, type StatsQuery } from "../src/domain/stats"
import { sumUp } from "../src/domain/sums"
import type { Approval, User } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const go = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const zone = (name: string) => Option.getOrThrow(DateTime.zoneMakeNamed(name))
const hours = (bounds: ReadonlyArray<string>) =>
  bounds.slice(1).map((b, i) => (Date.parse(b) - Date.parse(bounds[i]!)) / 3_600_000)

describe("the slots of a period", () => {
  const at = Date.parse("2026-12-27T07:20:00.000Z")
  it("are the last ones up to now, the one under way included", () => {
    const day = boundsOf("24h", zone("UTC"), at)
    expect(day).toHaveLength(25)
    expect([day[0], day.at(-1)]).toEqual(["2026-12-26T08:00:00.000Z", "2026-12-27T08:00:00.000Z"])
    const week = boundsOf("7d", zone("Europe/Rome"), at)
    expect([week[0], week.at(-1)]).toEqual(["2026-12-20T23:00:00.000Z", "2026-12-27T23:00:00.000Z"])
    const year = boundsOf("12m", zone("Europe/Rome"), at)
    expect(year).toHaveLength(13)
    expect([year[0], year[6], year.at(-1)]).toEqual([
      "2025-12-31T23:00:00.000Z",
      "2026-06-30T22:00:00.000Z",
      "2026-12-31T23:00:00.000Z"
    ])
  })
  it("a day on which the clock changes has 23 or 25 hours, and a day's hours stay an hour long", () => {
    const rome = zone("Europe/Rome")
    expect(hours(boundsOf("7d", rome, Date.parse("2026-03-31T12:00:00Z")))).toEqual([24, 24, 24, 24, 23, 24, 24])
    expect(hours(boundsOf("7d", rome, Date.parse("2026-10-26T12:00:00Z")))).toEqual([24, 24, 24, 24, 24, 25, 24])
    for (const now of ["2026-03-29T10:30:00Z", "2026-10-25T10:30:00Z"]) {
      expect(new Set(hours(boundsOf("24h", rome, Date.parse(now))))).toEqual(new Set([1]))
    }
    // Half an hour beside the others.
    expect(boundsOf("24h", zone("Asia/Kolkata"), at).at(-1)).toBe("2026-12-27T07:30:00.000Z")
  })
})

it("a percentile lies between two values where it falls there", () => {
  expect(percentile([], 0.5)).toBeUndefined()
  expect(percentile([4], 0.95)).toBe(4)
  expect(percentile([3, 1, 2, 4], 0.5)).toBe(2.5)
})

const run = (id: string, over: Partial<Run> = {}): Run => ({
  id: runId(id),
  tenant: tenantId("acme"),
  agentId: "clerk",
  status: "running",
  startedAt: "2026-12-27T07:00:00.000Z",
  requester: "dave",
  summary: {},
  ...over
})

describe("what is going now", () => {
  it("counts a team once, and as waiting when all its members at work wait for a person", () => {
    const parent = runId("team")
    const runs = [
      run("one"),
      run("team"),
      run("team.1.0", { parent, status: "waiting_approval" }),
      run("team.1.1", { parent, status: "succeeded" }),
      run("late", { status: "queued", startedAt: "2026-12-27T07:05:00.000Z" }),
      run("early", { status: "queued", startedAt: "2026-12-27T07:01:00.000Z" }),
      run("chat", { status: "waiting_input" })
    ]
    const asked = (id: string, askedAt?: string): Approval => ({
      id: approvalId(id),
      runId: runId("team.1.0"),
      tenant: tenantId("acme"),
      requester: "dave",
      amount: 1,
      status: "pending",
      ...(askedAt === undefined ? {} : { askedAt })
    })
    expect(goingOf(runs, [asked("a"), asked("b", "2026-12-27T07:03:00.000Z"), asked("c", "2026-12-27T07:02:00.000Z")]))
      .toEqual({
        atWork: 1,
        queued: 2,
        waitingApproval: 1,
        waitingInput: 1,
        queuedSince: "2026-12-27T07:01:00.000Z",
        approvalSince: "2026-12-27T07:02:00.000Z"
      })
    expect(goingOf([], [])).toEqual({ atWork: 0, queued: 0, waitingApproval: 0, waitingInput: 0 })
  })
})

let n = 0
const model = (
  of: string,
  ts: string,
  tokens: ReadonlyArray<readonly [string, number, number] | undefined>
): RunEvent => ({
  id: `${of}:${++n}`,
  runId: of,
  ts,
  attempt: 1,
  kind: "model",
  proposal: {},
  durationMs: 1,
  calls: tokens.map((t) => ({
    model: t?.[0] ?? "m1",
    provider: "anthropic",
    system: "",
    user: "",
    tools: [],
    ranIn: "worker",
    durationMs: 1,
    ...(t === undefined
      ? {}
      : { response: { text: "", stop: "end", usage: { inputTokens: t[1], outputTokens: t[2] } } })
  }))
})

it("a run's record adds up to its tokens by model, retries included, its last moment and what it asked for", () => {
  const approval = (ts: string): RunEvent => ({
    id: `r:${++n}`,
    runId: "r",
    ts,
    attempt: 1,
    kind: "approval",
    approvalId: "appr-r-1",
    tool: "pay",
    args: {},
    amount: 1
  })
  const sums = sumUp([
    model("r", "2026-12-27T07:00:00.000Z", [["m1", 10, 1], undefined, ["m2", 5, 5]]),
    model("r", "2026-12-27T07:00:09.000Z", [["m1", 20, 2]]),
    approval("2026-12-27T07:00:05.000Z"),
    approval("2026-12-27T07:00:06.000Z")
  ])
  expect(sums).toEqual({
    lastAt: "2026-12-27T07:00:09.000Z",
    usage: [
      { provider: "anthropic", model: "m1", calls: 3, inputTokens: 30, outputTokens: 3 },
      { provider: "anthropic", model: "m2", calls: 1, inputTokens: 5, outputTokens: 5 }
    ],
    asked: [{ approvalId: "appr-r-1", at: "2026-12-27T07:00:05.000Z" }]
  })
  expect(sumUp([])).toEqual({ usage: [], asked: [] })
})

describe("the two stores", () => {
  it("count the same, whatever is asked", async () => {
    // The same numbers at every run of this test.
    let seed = 7
    const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below
    const pick = <T>(of: ReadonlyArray<T>) => of[random(of.length)]!
    const start = Date.parse("2026-11-01T00:00:00Z")
    const { pool, store: postgres } = await freshStore()
    const memory = new MemoryStore()
    const both: Store[] = [postgres, memory]
    const runs: Run[] = []
    for (let i = 0; i < 300; i++) {
      const lead = random(4) === 0 ? runs.filter((r) => !r.parent)[0] : undefined
      const [status, outcome] = pick(
        [
          ["succeeded", "succeeded"],
          ["failed", "escalated"],
          ["failed", undefined],
          ["cancelled", "cancelled"],
          ["running", undefined]
        ] as const
      )
      const uuid = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`
      runs.push(run(
        lead ? `${lead.id}.${i}.0` : random(5) === 0 ? `free-${i}` : manualRunId(jobId(pick(["j1", "j2"])), uuid),
        {
          // A team's members are its lead's tenant's.
          tenant: lead?.tenant ?? tenantId(i % 4 === 3 ? "globex" : "acme"),
          agentId: pick(["a", "b", "c"]),
          startedAt: new Date(start + random(5 * 86_400) * 1000).toISOString(),
          status,
          outcome,
          ...(lead ? { parent: lead.id } : {}),
          ...(random(6) === 0 ? { trial: true } : {})
        }
      ))
    }
    for (const s of both) for (const r of runs) await go(s.upsertRun(r))
    const approvals = runs.slice(0, 80).map((r, i): Approval => ({
      id: approvalId(`appr-${i}`),
      runId: r.id,
      tenant: r.tenant,
      requester: "dave",
      amount: 1,
      status: "pending"
    }))
    const decided = approvals.map((a, i) =>
      random(3) === 0 ? undefined : {
        ...a,
        status: pick(["approved", "rejected"] as const),
        decidedBy: "x",
        decidedAt: new Date(Date.parse(runs[i]!.startedAt) + random(4000) * 1000).toISOString()
      }
    )
    for (const s of both) for (const a of approvals) await go(s.insertApprovalIfAbsent(a))
    for (const s of both) for (const d of decided) if (d) await go(s.decideApproval(d))
    await pool.query("UPDATE runs SET ended_at = NULL")
    await pool.query("UPDATE approvals SET asked_at = NULL")
    memory.ended.clear()
    for (const { askedAt: _, ...a } of memory.approvals.values()) memory.approvals.set(a.id, a)
    for (const [i, r] of runs.entries()) {
      const sums = {
        lastAt: new Date(Date.parse(r.startedAt) + random(9000) * 100).toISOString(),
        usage: ["m1", "m2"].slice(random(3)).map((m) => ({
          provider: "anthropic",
          model: m,
          calls: 1 + random(5),
          inputTokens: random(10_000),
          outputTokens: random(900)
        })),
        asked: i < 80
          ? [{ approvalId: `appr-${i}`, at: new Date(Date.parse(r.startedAt) + random(100) * 1000).toISOString() }]
          : []
      }
      for (const s of both) await go(s.countRun(r.id, sums))
    }
    const bounds = boundsOf("7d", zone("Europe/Rome"), Date.parse("2026-11-04T10:00:00Z"))
    const queries: StatsQuery[] = [undefined, "a", "b", "nobody"].flatMap((agent) =>
      [undefined, "j1", "j2", ""].flatMap((job) =>
        [true, false].map((trials) => ({
          tenant: tenantId("acme"),
          bounds,
          trials,
          ...(agent === undefined ? {} : { agent }),
          ...(job === undefined ? {} : { job })
        }))
      )
    )
    const close = (v: unknown): unknown =>
      JSON.parse(JSON.stringify(v, (_, x) => typeof x === "number" ? Number(x.toFixed(6)) : x))
    let runsSeen = 0
    for (const q of queries) {
      const [p, m] = await Promise.all(both.map((s) => go(s.readStats(q))))
      expect(close(p), JSON.stringify(q)).toEqual(close(m))
      runsSeen += Object.values(p!.total.ends).reduce((a, b) => a + b, 0)
    }
    expect(runsSeen).toBeGreaterThan(500)
    for (const trials of [true, false]) {
      const [p, m] = await Promise.all(both.map((s) => go(s.readAllStats({ bounds, trials }))))
      expect(close(p)).toEqual(close(m))
      // Each tenant's line says what its own dashboard does.
      expect(p!.tenants.map((t) => t.id).sort()).toEqual(["acme", "globex"])
      for (const { id, ...line } of p!.tenants) {
        const { approvals: _, ...own } = (await go(postgres.readStats({ tenant: tenantId(id), bounds, trials }))).total
        expect(close(line)).toEqual(close(own))
      }
    }
  })
})

describe("a tenant's dashboard", async () => {
  const temporal = await freshTemporal()
  const users: User[] = [...demoUsers, { id: "nora", tenant: tenantId("acme"), roles: [], displayName: "Nora" }]
  const auth = new DevAuthenticator("test", users)
  const { pool, store } = await freshStore()
  const app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: temporal.controller,
    ingestToken: "ingest",
    scopes: { ...noScopes, tenants: { acme: { teams: [], secrets: [], concurrentRuns: 3 } } }
  })
  afterAll(() => app.dispose())
  const get = async (who: string, path: string) => {
    const res = await app.request(`/api${path}`, {
      headers: { authorization: `Bearer ${auth.issue(who, Date.now())}` }
    })
    return { status: res.status, body: await res.json() as unknown }
  }
  const report = (path: string, body: unknown) =>
    app.request(`/internal${path}`, {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify(body)
    })

  it("shows what workers reported, its tokens once the run has been over for half a minute", async () => {
    const r = run(manualRunId(jobId("refunds"), "00000000-0000-4000-8000-000000000001"), {
      startedAt: new Date(Date.now() - 5000).toISOString()
    })
    expect((await report("/runs", r)).status).toBe(200)
    const now = async () => Schema.decodeUnknownSync(DashboardNowSchema)((await get("bob", "/dashboard/now")).body)
    expect(await now()).toEqual({ atWork: 1, limit: 3, queued: 0, waitingApproval: 0, waitingInput: 0 })
    expect((await report("/events", model(r.id, r.startedAt, [["m1", 40, 4]]))).status).toBe(200)
    expect((await report("/runs", { ...r, status: "succeeded", outcome: "succeeded" })).status).toBe(200)
    expect(await now()).toMatchObject({ atWork: 0 })
    expect(await app.countEndedRuns()).toBe(0)
    await pool.query(
      "UPDATE runs SET ended_at = ended_at - interval '1 minute', started_at = started_at - interval '1 minute'"
    )
    expect(await app.countEndedRuns()).toBe(1)
    expect(await app.countEndedRuns()).toBe(0)
    const { body, status } = await get("bob", "/dashboard?period=7d&zone=Europe%2FRome")
    expect(status).toBe(200)
    const d = Schema.decodeUnknownSync(DashboardSchema)(body)
    expect(d).toMatchObject({
      period: "7d",
      step: "day",
      total: { ends: { succeeded: 1 }, inputTokens: 40, outputTokens: 4 }
    })
    expect(d.slots).toHaveLength(7)
    expect(d.jobs).toMatchObject([{ id: "refunds" }])
    expect(d.models).toMatchObject([{ provider: "anthropic", model: "m1", calls: 1 }])
  })

  it("counts a run whose record does not read, or whose sums cannot be kept, without its tokens, and goes on", async () => {
    const ids = ["odd", "torn", "whole"]
    for (const id of ids) {
      await go(store.upsertRun(run(id, { startedAt: "2026-01-05T10:00:00.000Z", status: "succeeded" })))
    }
    await pool.query(
      "INSERT INTO run_events (id, run_id, ts, doc) VALUES ('torn:1','torn',now(),'{\"kind\":\"model\"}')"
    )
    // The record keeps a NUL character, as it is JSON; a column of text does not.
    await go(store.appendRunEvent(model("odd", "2026-01-05T10:00:30.000Z", [["m\u0000", 1, 1]])))
    await go(store.appendRunEvent(model("whole", "2026-01-05T10:00:30.000Z", [["m1", 1, 1]])))
    await pool.query("UPDATE runs SET ended_at = NULL WHERE id = ANY($1)", [ids])
    expect(await app.countEndedRuns()).toBe(3)
    expect(await app.countEndedRuns()).toBe(0)
    const { rows } = await pool.query(
      "SELECT id, counted, extract(epoch FROM ended_at - started_at)::int AS s FROM runs WHERE id = ANY($1) ORDER BY id",
      [ids]
    )
    expect(rows).toEqual([
      { id: "odd", counted: true, s: null },
      { id: "torn", counted: true, s: null },
      { id: "whole", counted: true, s: 30 }
    ])
  })

  it("is read by every role of the tenant, by nobody without one, and never of another tenant", async () => {
    for (const who of ["alice", "bob", "mia", "carol"]) {
      expect((await get(who, "/dashboard")).status, who).toBe(200)
      expect((await get(who, "/dashboard/now")).status, who).toBe(200)
    }
    expect((await get("nora", "/dashboard")).status).toBe(403)
    expect((await get("nora", "/dashboard/now")).status).toBe(403)
    expect((await app.request("/api/dashboard")).status).toBe(401)
    expect((await get("zed", "/dashboard?period=12m")).body).toMatchObject({
      total: { ends: {} },
      jobs: [],
      agents: []
    })
  })

  it("says what is wrong with a question instead of answering another", async () => {
    expect(await get("bob", "/dashboard?period=8d")).toMatchObject({ status: 400 })
    expect(await get("bob", "/dashboard?zone=Rome%2FNowhere")).toMatchObject({ status: 400 })
  })
})
