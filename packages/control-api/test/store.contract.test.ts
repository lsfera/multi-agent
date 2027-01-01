import { decodeSpec } from "@agent-platform/arc-llm"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { type RunId, RunStatusSchema } from "@agent-platform/contracts"
import { startPostgres } from "@agent-platform/testing"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import {
  type Agent,
  type ApiIntegration,
  type Approval,
  decodeJob,
  MemoryStore,
  poolQueryable,
  PostgresStore,
  type Run,
  type Store,
  type TenantId
} from "../src"
import { taskState } from "../src/domain/a2a-task"
import { MAX_DELIVERY_ATTEMPTS } from "../src/domain/events"
import { approvalId, jobId, runId as toRunId, tenantId } from "../src/domain/ids"
import { GONE_MS } from "../src/domain/installs"
import type { TenantMove } from "../src/domain/moves"
import { a2aRunId, manualRunId } from "../src/domain/run-ids"
import {
  agentVersion,
  integrationVersion,
  jobVersion,
  releaseVersion,
  typedVersion,
  type Version
} from "../src/domain/versions"
import { withAuditLog } from "../src/store/audit-log"
import {
  type A2aTasks,
  type A2aTasksQuery,
  type AgentTestRef,
  type DefinitionVersion,
  MAX_LISTED_INPUT,
  type PackWrite,
  type ReleaseTest,
  type TestRun
} from "../src/store/store"
import { reportCases } from "./run-report-cases"

// The same contract runs against every adapter: memory, and Postgres on a real server started for these tests.
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})

const adapters: Array<
  [
    string,
    () => Promise<{
      store: Store
      sql?: (q: string) => Promise<unknown>
      rewind: () => Promise<void>
      /** Makes every run and approval one of before it was kept when they ended and were asked for. */
      asBefore: () => Promise<void>
      /** Says when a run ended, to the microsecond where the adapter keeps one. */
      endedAt: (id: RunId, at: string) => Promise<void>
      /** Makes the machine's last word this old. */
      unheardFor: (host: string, ms: number) => Promise<void>
      /** Another API instance on the same database (a store of its own, with a pool of its own, of this size). */
      another: (poolSize?: number) => Promise<Store>
    }>
  ]
> = [
  ["memory", async () => {
    const store = new MemoryStore()
    // Makes every failed event's last failure old, so its back-off is over.
    return {
      store,
      rewind: async () => void [...store.outbox.values()].forEach((e) => (e.lastAttemptMs = 0)),
      endedAt: async (id, at) => void store.ended.set(id, at),
      asBefore: async () => {
        store.ended.clear()
        for (const { askedAt: _, ...a } of store.approvals.values()) store.approvals.set(a.id, a)
      },
      unheardFor: async (host, ms) => {
        for (const [k, h] of store.toolHosts) {
          if (h.host === host) store.toolHosts.set(k, { ...h, heardAt: Date.now() - ms })
        }
      },
      another: async () => store // one process: the one store is every instance
    }
  }],
  ["postgres", async () => {
    // A database of its own, so no test sees another's rows.
    const url = await postgres.database()
    const pool = new pg.Pool({ connectionString: url })
    // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
    pool.on("error", () => {})
    pools.push(pool)
    const store = new PostgresStore(poolQueryable(pool))
    await run(store.ensureSchema())
    return {
      store,
      sql: (q) => pool.query(q),
      another: async (poolSize = 10) => {
        const other = new pg.Pool({ connectionString: url, max: poolSize })
        other.on("error", () => {})
        pools.push(other)
        return new PostgresStore(poolQueryable(other))
      },
      rewind: async () => void (await pool.query("UPDATE outbox SET last_attempt_at = now() - interval '1 day'")),
      endedAt: async (id, at) => void (await pool.query("UPDATE runs SET ended_at = $2 WHERE id = $1", [id, at])),
      asBefore: async () => {
        await pool.query("UPDATE runs SET ended_at = NULL")
        await pool.query("UPDATE approvals SET asked_at = NULL")
      },
      unheardFor: async (host, ms) =>
        void (await pool.query(
          "UPDATE tool_hosts SET heard_at = now() - $2::int * interval '1 millisecond' WHERE host = $1",
          [host, ms]
        ))
    }
  }]
]

describe.each(adapters)("Store contract: %s", (_, make) => {
  const id = () => randomUUID()
  const runOf = () => toRunId(id())
  const tenantOf = () => tenantId(id())
  const mkRun = (tenant: TenantId, over: Partial<Run> = {}): Run => ({
    id: runOf(),
    tenant,
    agentId: "refund-agent",
    status: "running",
    startedAt: "2026-12-12T10:00:00.000Z",
    requester: "dave",
    summary: { orderId: "o-1", amount: 45.5 },
    ...over
  })
  const mkApproval = (tenant: TenantId, over: Partial<Approval> = {}): Approval => ({
    id: approvalId(id()),
    runId: runOf(),
    tenant,
    requester: "dave",
    amount: 45.5,
    status: "pending",
    tool: "payments.refund",
    toolDescription: "Refund",
    summary: { orderId: "o-1", amount: 45.5 },
    ...over
  })

  describe("HealthStore", () => {
    it("answers a ping while the database is there", async () => {
      const { store } = await make()
      await expect(run(store.ping())).resolves.toBeUndefined()
    })
  })

  describe("MoveStore", () => {
    it("moves a tenant's standing on only from where it was, and keeps tenants apart", async () => {
      const { store } = await make()
      const [t, other] = [tenantOf(), tenantOf()]
      const paused: TenantMove = {
        tenant: t,
        state: "paused",
        since: "2026-12-25T10:00:00.000Z",
        schedules: { digest: true, "stock-check": false }
      }
      expect(await run(store.getMove(t))).toBeUndefined()
      expect(await run(store.setMove("paused", paused))).toBe(false) // nobody is moving it
      expect(await run(store.setMove(undefined, paused))).toBe(true)
      expect(await run(store.setMove(undefined, { ...paused, state: "arriving" }))).toBe(false)
      expect(await run(store.getMove(t))).toEqual(paused)
      expect(await run(store.getMove(other))).toBeUndefined()

      const moved: TenantMove = { ...paused, state: "moved", to: "https://own.example" }
      expect(await run(store.setMove("arriving", moved))).toBe(false)
      expect(await run(store.setMove("paused", moved))).toBe(true)
      await run(store.setMove(undefined, { tenant: other, state: "arriving", since: paused.since }))
      expect(await run(store.listMoves())).toEqual(
        expect.arrayContaining([moved, { tenant: other, state: "arriving", since: paused.since }])
      )
      expect(await run(store.endMove(t, "paused"))).toBe(false)
      expect(await run(store.endMove(other, "arriving"))).toBe(true)
      expect(await run(store.getMove(other))).toBeUndefined()
      expect(await run(store.getMove(t))).toEqual(moved)
    })

    it("lets one of many that move it at once win", async () => {
      const { another, store } = await make()
      const t = tenantOf()
      const stores = [store, await another()]
      const won = await Promise.all(
        Array.from(
          { length: 8 },
          (_, i) => run(stores[i % 2]!.setMove(undefined, { tenant: t, state: "paused", since: String(i) }))
        )
      )
      expect(won.filter((w) => w)).toHaveLength(1)
    })
  })

  describe("RunStore", () => {
    it.each(reportCases)("a report: $name (the table of domain/run.ts)", async ({ known, report, written, after }) => {
      const { store } = await make()
      const tenant = tenantOf()
      const id = runOf()
      if (known) await run(store.insertRunIfAbsent(mkRun(tenant, { id, ...known })))
      expect(await run(store.upsertRun(mkRun(tenant, { id, ...report })))).toBe(written)
      expect(await run(store.getRun(id))).toMatchObject(known ? after : { ...report, ...after })
    })

    it("pages runs newest first, runs that started together by id, with no run twice or missed", async () => {
      const { store } = await make()
      const t = tenantOf()
      const same = "2026-12-12T10:00:00.000Z"
      const made = [
        mkRun(t, { startedAt: "2026-12-12T09:00:00.000Z" }),
        mkRun(t, { startedAt: same }),
        mkRun(t, { startedAt: same }),
        mkRun(t, { startedAt: same }),
        mkRun(t, { startedAt: "2026-12-12T11:00:00.000Z" })
      ]
      for (const r of made) await run(store.upsertRun(r))
      const seen: string[] = []
      let before: { startedAt: string; id: string } | undefined
      for (;;) {
        const page = await run(store.listRuns(t, { limit: 2, ...(before ? { before } : {}) }))
        expect(page.length).toBeLessThanOrEqual(2)
        if (page.length === 0) break
        seen.push(...page.map((r) => r.id))
        before = { startedAt: page.at(-1)!.startedAt, id: page.at(-1)!.id }
      }
      expect(seen).toHaveLength(5)
      expect(new Set(seen).size).toBe(5)
      expect(seen[0]).toBe(made[4]!.id)
      expect(seen[4]).toBe(made[0]!.id)
      const together = seen.slice(1, 4)
      expect(together).toEqual([...together].sort().reverse())
    })

    describe("A2A tasks", () => {
      const stock = jobId("stock")
      const taskRun = (tenant: TenantId, over: Partial<Run> = {}, job = stock) =>
        mkRun(tenant, { id: a2aRunId(job, id()), requester: "a2a:ordering", ...over })
      const listed = (store: Store, tenant: TenantId, over: Partial<A2aTasksQuery> = {}) =>
        run(store.listA2aTasks({ tenant, job: stock, requester: "a2a:ordering", limit: 100, ...over }))
      const idsOf = (found: A2aTasks) => found.tasks.map((t) => t.run.id)

      it("are a caller's own of one job: no other tenant's, caller's or job's, though one job's id begins another's", async () => {
        const { store } = await make()
        const [t, other] = [tenantOf(), tenantOf()]
        const mine = taskRun(t)
        const theirs = [
          taskRun(other),
          taskRun(t, { requester: "a2a:audit" }),
          taskRun(t, {}, jobId("stock-check")),
          taskRun(t, {}, jobId("sto")),
          mkRun(t, { id: manualRunId(stock, id()), requester: "a2a:ordering" }),
          mkRun(t, { id: toRunId(`a2a-stock-${id()}`), requester: "a2a:ordering" })
        ]
        for (const r of [mine, ...theirs]) await run(store.upsertRun(r))
        expect(await listed(store, t)).toEqual({ tasks: [{ run: mine, at: mine.startedAt }], total: 1 })
        expect(idsOf(await listed(store, t, { job: jobId("stock-check") }))).toEqual([theirs[2]!.id])
        // Nor by naming another's run.
        for (const r of theirs) expect(await listed(store, t, { runId: r.id })).toEqual({ tasks: [], total: 0 })
      })

      it("stand since they ended, else since they started, the latest first, and page without a gap or a repeat", async () => {
        const { store, endedAt } = await make()
        const t = tenantOf()
        const going = (startedAt: string) => taskRun(t, { startedAt })
        const ended = () => taskRun(t, { startedAt: "2026-12-12T08:00:00.000Z", status: "succeeded" })
        const [late, early] = [going("2026-12-12T12:00:00.000Z"), going("2026-12-12T09:00:00.000Z")]
        // Five within one millisecond, which only their ids tell apart.
        const together = [ended(), ended(), ended(), ended(), ended()]
        const last = ended()
        for (const r of [late, early, ...together, last]) await run(store.upsertRun(r))
        for (const [i, r] of together.entries()) await endedAt(r.id, `2026-12-12T10:00:00.123${9 - i}00Z`)
        await endedAt(last.id, "2026-12-12T11:00:00.000Z")
        const order = [late.id, last.id, ...together.map((r) => r.id).sort().reverse(), early.id]

        const all = await listed(store, t)
        expect(idsOf(all)).toEqual(order)
        expect(all.tasks.map((x) => x.at)).toEqual([
          "2026-12-12T12:00:00.000Z",
          "2026-12-12T11:00:00.000Z",
          ...together.map(() => "2026-12-12T10:00:00.123Z"),
          "2026-12-12T09:00:00.000Z"
        ])
        for (const limit of [1, 2, 3]) {
          const seen: string[] = []
          let after: A2aTasksQuery["after"]
          for (;;) {
            const page = await listed(store, t, { limit, after })
            expect(page.total).toBe(order.length)
            const end = page.tasks.at(-1)
            if (!end) break
            seen.push(...idsOf(page))
            after = { at: end.at, id: end.run.id }
          }
          expect(seen).toEqual(order)
        }
        // From this time on, that time included, as it is said.
        const since = await listed(store, t, { since: "2026-12-12T10:00:00.123Z" })
        expect([idsOf(since), since.total]).toEqual([order.slice(0, -1), 7])
        expect(idsOf(await listed(store, t, { since: "2026-12-12T10:00:00.124Z" }))).toEqual(order.slice(0, 2))
        expect(await listed(store, t, { runId: last.id, state: "completed" })).toMatchObject({ total: 1 })
        expect(await listed(store, t, { runId: last.id, state: "working" })).toEqual({ tasks: [], total: 0 })
        // A filter and a page: the total is of what matches, not of what is left.
        const completed = await listed(store, t, {
          state: "completed",
          limit: 1,
          after: {
            at: "2026-12-12T11:00:00.000Z",
            id: last.id
          }
        })
        expect([completed.tasks.length, completed.total]).toEqual([1, 6])
      })

      it("are filtered by the state that domain/a2a-task.ts says, whatever the status and outcome", async () => {
        const { store } = await make()
        const t = tenantOf()
        const outcomes = [
          undefined,
          "succeeded",
          "denied",
          "rejected",
          "cancelled",
          "escalated",
          "parked",
          "would_write"
        ]
        const runs = RunStatusSchema.literals.flatMap((status) =>
          outcomes.map((outcome) => taskRun(t, { status, outcome }))
        )
        for (const r of runs) await run(store.upsertRun(r))
        for (const state of ["working", "completed", "canceled", "rejected", "failed"] as const) {
          const expected = runs.filter((r) => taskState(r) === state).map((r) => r.id).sort()
          expect(expected.length).toBeGreaterThan(0)
          const found = await listed(store, t, { state })
          expect(idsOf(found).sort()).toEqual(expected)
          expect(found.total).toBe(expected.length)
        }
      })
    })

    it("says what runs were started with, but not of one that says nothing yet or too much", async () => {
      const { store } = await make()
      const t = tenantOf()
      const [one, silent, long, talks] = [mkRun(t), mkRun(t), mkRun(t), mkRun(t)]
      for (const r of [one, silent, long, talks]) await run(store.upsertRun(r))
      const entry = (r: Run, at: number) => ({ id: `${r.id}:${at}`, runId: r.id, ts: r.startedAt, attempt: 1 })
      const input = (r: Run, given: Record<string, unknown>) => ({
        ...entry(r, 0),
        kind: "input" as const,
        agentId: r.agentId,
        requester: r.requester,
        input: given
      })
      const said = (r: Run) => ({
        ...entry(r, 1),
        kind: "message" as const,
        step: 1,
        from: "agent" as const,
        text: "?"
      })
      await run(store.appendRunEvent(input(one, { b: "a\u0000b", a: { n: 1 } })))
      await run(store.appendRunEvent(said(one)))
      await run(store.appendRunEvent(input(long, { text: "x".repeat(MAX_LISTED_INPUT) })))
      await run(store.appendRunEvent(said(talks)))
      const inputs = await run(store.listRunInputs([one, silent, long, talks].map((r) => r.id)))
      expect([...inputs]).toEqual([[one.id, { b: "a\u0000b", a: { n: 1 } }]])
      expect((await run(store.listRunInputs([]))).size).toBe(0)
    })

    it("round-trips runs, keeps tenants apart and orders newest first", async () => {
      const { store } = await make()
      const t = tenantOf(), other = tenantOf()
      const older = mkRun(t, { startedAt: "2026-12-12T09:00:00.000Z" })
      const newer = mkRun(t, { startedAt: "2026-12-12T11:00:00.000Z" })
      await run(store.upsertRun(older))
      await run(store.upsertRun(newer))
      await run(store.upsertRun(mkRun(other)))
      expect((await run(store.listRuns(t, { limit: 10 }))).map((r) => r.id)).toEqual([newer.id, older.id])
      expect(await run(store.getRun(newer.id))).toEqual(newer)
      expect(await run(store.getRun(runOf()))).toBeUndefined()
      await run(store.upsertRun({ ...newer, status: "succeeded", outcome: "refunded" }))
      expect(await run(store.getRun(newer.id))).toMatchObject({
        status: "succeeded",
        outcome: "refunded",
        startedAt: newer.startedAt
      })
    })

    it("inserts a run once and leaves the one there as it is", async () => {
      const { store } = await make()
      const t = tenantOf(), other = tenantOf()
      const first = mkRun(t)
      await run(store.insertRunIfAbsent(first))
      await run(store.upsertRun({ ...first, status: "succeeded", outcome: "succeeded" }))
      await run(store.insertRunIfAbsent(first))
      await run(store.insertRunIfAbsent({ ...first, tenant: other }))
      expect(await run(store.getRun(first.id))).toMatchObject({ tenant: t, status: "succeeded" })
    })

    it("only moves a run forward, in its own tenant, and says whether it wrote", async () => {
      const { store } = await make()
      const t = tenantOf(), other = tenantOf()
      const first = mkRun(t, { status: "running", startedAt: "2026-12-12T10:00:00.000Z" })
      expect(await run(store.upsertRun(first))).toBe(true)
      // the workflow's own first report replaces the start time the first activity guessed
      const waiting = { ...first, status: "waiting_approval" as const, startedAt: "2026-12-12T10:00:02.000Z" }
      expect(await run(store.upsertRun(waiting))).toBe(true)
      expect(await run(store.getRun(first.id))).toMatchObject({
        status: "waiting_approval",
        startedAt: waiting.startedAt
      })
      // who asked and which agent are fixed by the first report
      expect(await run(store.upsertRun({ ...waiting, requester: "someone-else", agentId: "other-agent" }))).toBe(true)
      expect(await run(store.getRun(first.id))).toMatchObject({ requester: first.requester, agentId: first.agentId })
      // another tenant cannot take the id
      expect(await run(store.upsertRun({ ...waiting, tenant: other }))).toBe(false)
      expect((await run(store.getRun(first.id)))?.tenant).toBe(t)
      // an ended run stays ended: a late report is refused, the same last report again is taken
      const done = { ...waiting, status: "succeeded" as const, outcome: "succeeded" }
      expect(await run(store.upsertRun(done))).toBe(true)
      expect(await run(store.upsertRun({ ...done, status: "running", outcome: undefined }))).toBe(false)
      expect(await run(store.upsertRun({ ...done, status: "failed", outcome: "denied" }))).toBe(false)
      expect(await run(store.upsertRun({ ...done, outcome: "rejected" }))).toBe(false)
      expect(await run(store.upsertRun(done))).toBe(true)
      expect(await run(store.getRun(first.id))).toMatchObject({ status: "succeeded", outcome: "succeeded" })
    })

    it("keeps the lead of a member's run, as first reported", async () => {
      const { store } = await make()
      const t = tenantOf()
      const lead = mkRun(t)
      const member = mkRun(t, { parent: lead.id })
      await run(store.upsertRun(lead))
      await run(store.upsertRun(member))
      await run(store.upsertRun({ ...member, parent: undefined, status: "succeeded" }))
      expect(await run(store.getRun(member.id))).toMatchObject({ parent: lead.id, status: "succeeded" })
      expect(await run(store.getRun(lead.id))).toEqual(lead) // no parent field at all
    })

    describe("turns", () => {
      /** A run of this job, asking later than the ones made before it. */
      let minute = 0
      const ofJob = (tenant: TenantId, job: string, over: Partial<Run> = {}) =>
        mkRun(tenant, {
          id: manualRunId(jobId(job), id()),
          startedAt: new Date(Date.UTC(2026, 11, 12, 10, minute++)).toISOString(),
          ...over
        })
      const statusOf = async (store: Store, r: Run) => (await run(store.getRun(r.id)))?.status
      const turns = async (store: Store) =>
        (await run(store.pendingEvents(100))).flatMap(({ event: e }) => e._tag === "TurnGranted" ? [e.runId] : [])

      it("lets a tenant's runs start up to its limit, and the longest waiting next when one ends", async () => {
        const { store } = await make()
        const t = tenantOf()
        const [a, b, c, d] = [ofJob(t, "one"), ofJob(t, "two"), ofJob(t, "one"), ofJob(t, "two")] as const
        const limits = { tenant: 2 }
        expect(await run(store.askTurn(a, limits))).toBe("granted")
        expect(await run(store.askTurn(b, limits))).toBe("granted")
        // d asks before c, but c was started first
        expect(await run(store.askTurn(d, limits))).toBe("waits")
        expect(await run(store.askTurn(c, limits))).toBe("waits")
        expect(await run(store.askTurn(c, limits))).toBe("waits") // asking again changes nothing
        expect(await statusOf(store, c)).toBe("queued")
        expect(await run(store.countQueuedRuns(t))).toBe(2)
        expect(await run(store.listWaitingTenants())).toEqual([t])
        expect(await run(store.grantTurns(t, 2))).toBe(0)

        await run(store.upsertRun({ ...a, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, 2))).toBe(1)
        expect(await statusOf(store, c)).toBe("running")
        expect(await statusOf(store, d)).toBe("queued")
        expect(await turns(store)).toEqual([c.id]) // those that were not asking are told
        expect(await run(store.askTurn(c, limits))).toBe("granted") // and c hears yes, without taking another place
        expect(await run(store.askTurn(d, limits))).toBe("waits")
      })

      it("keeps a job to its own limit, without holding up the tenant's others", async () => {
        const { store } = await make()
        const t = tenantOf()
        const [a, b, c] = [ofJob(t, "one"), ofJob(t, "one"), ofJob(t, "two")] as const
        expect(await run(store.askTurn(a, { job: 1 }))).toBe("granted")
        expect(await run(store.askTurn(b, { job: 1 }))).toBe("waits")
        expect(await run(store.askTurn(c, { job: 1 }))).toBe("granted")
        await run(store.upsertRun({ ...c, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, undefined))).toBe(0) // the place that came free is another job's
        await run(store.upsertRun({ ...a, status: "failed", outcome: "escalated" }))
        expect(await run(store.grantTurns(t, undefined))).toBe(1)
        expect(await statusOf(store, b)).toBe("running")
      })

      it("counts neither a run that waits for a person, nor a team's members, nor another tenant's", async () => {
        const { store } = await make()
        const t = tenantOf()
        const limits = { tenant: 1 }
        const lead = ofJob(t, "one")
        expect(await run(store.askTurn(lead, limits))).toBe("granted")
        await run(store.upsertRun(mkRun(t, { parent: lead.id })))
        expect(await run(store.askTurn(ofJob(tenantOf(), "one"), limits))).toBe("granted")
        await run(store.upsertRun({ ...lead, status: "waiting_approval" }))
        expect(await run(store.askTurn(ofJob(t, "one"), limits))).toBe("granted")
        // The person answered: it goes on at once, and for that moment the tenant is over its limit.
        expect(await run(store.upsertRun(lead))).toBe(true)
        expect(await run(store.askTurn(ofJob(t, "one"), limits))).toBe("waits")
      })

      it("counts a team once, and not while its members at work all wait for a person", async () => {
        const { store } = await make()
        const t = tenantOf()
        const lead = ofJob(t, "one")
        const [one, two] = [mkRun(t, { parent: lead.id }), mkRun(t, { parent: lead.id })] as const
        const next = ofJob(t, "one")
        expect(await run(store.askTurn(lead, { tenant: 1 }))).toBe("granted")
        for (const m of [one, two]) await run(store.upsertRun(m))
        expect(await run(store.askTurn(next, { tenant: 1 }))).toBe("waits")
        await run(store.upsertRun({ ...one, status: "waiting_approval" }))
        expect(await run(store.grantTurns(t, 1))).toBe(0) // the other is at work
        await run(store.upsertRun({ ...two, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, 1))).toBe(1)
        // The member is answered: its team is at work again, and the tenant over its limit for that moment.
        await run(store.upsertRun(one))
        await run(store.upsertRun({ ...next, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.askTurn(ofJob(t, "one"), { tenant: 1 }))).toBe("waits")
        // It ends, and its lead goes on by itself.
        await run(store.upsertRun({ ...one, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, 1))).toBe(0)
        await run(store.upsertRun({ ...lead, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, 1))).toBe(1)
      })

      it("holds a place for no run that a worker has not taken up", async () => {
        const { store } = await make()
        const t = tenantOf()
        const kept = ofJob(t, "one", { status: "queued" })
        await run(store.insertRunIfAbsent(kept))
        expect(await run(store.listWaitingTenants())).toEqual([])
        expect(await run(store.grantTurns(t, undefined))).toBe(0)
        expect(await run(store.countQueuedRuns(t))).toBe(1) // though it counts as one that waits
        expect(await run(store.askTurn(ofJob(t, "one"), { tenant: 1 }))).toBe("granted")
        expect(await run(store.askTurn({ ...kept, status: "running" }, { tenant: 1 }))).toBe("waits")
      })

      it("counts what a worker has something to do for, by tenant", async () => {
        const { store } = await make()
        const [t, other, idle] = [tenantOf(), tenantOf(), tenantOf()] as const
        const of = async (tenant?: TenantId) => new Map(await run(store.countRunsAtWork(tenant)))
        const [a, b] = [ofJob(t, "one"), ofJob(t, "one")] as const
        await run(store.askTurn(a, { tenant: 1 }))
        await run(store.askTurn(b, { tenant: 1 })) // waits for its turn: nothing to do for it
        await run(store.upsertRun(mkRun(t, { parent: a.id }))) // a member is at work itself
        await run(store.insertRunIfAbsent(ofJob(t, "one", { status: "queued" }))) // no worker has taken it up
        await run(store.upsertRun(mkRun(other)))
        await run(store.upsertRun(mkRun(idle, { status: "waiting_input" })))
        await run(store.upsertRun(mkRun(idle, { status: "failed", outcome: "escalated" })))
        const all = await of()
        expect([all.get(t), all.get(other), all.get(idle)]).toEqual([3, 1, undefined])
        expect(await of(t)).toEqual(new Map([[t, 3]]))
        expect(await of(idle)).toEqual(new Map())
      })

      it("gives no place to a run that was stopped while it waited, nor to another tenant's id", async () => {
        const { store } = await make()
        const t = tenantOf()
        const [a, b, c] = [ofJob(t, "one"), ofJob(t, "one"), ofJob(t, "one")] as const
        for (const r of [a, b, c]) await run(store.askTurn(r, { tenant: 1 }))
        await run(store.upsertRun({ ...b, status: "cancelled", outcome: "cancelled" }))
        await run(store.upsertRun({ ...a, status: "succeeded", outcome: "succeeded" }))
        expect(await run(store.grantTurns(t, 1))).toBe(1)
        expect([await statusOf(store, b), await statusOf(store, c)]).toEqual(["cancelled", "running"])
        expect(await run(store.askTurn({ ...c, tenant: tenantOf() }, { tenant: 1 }))).toBe("refused")
        expect(await run(store.getRun(c.id))).toMatchObject({ tenant: t, status: "running" })
      })

      it("holds the limit when many ask at once on several instances, and gives every place in the end", async () => {
        const { store, another } = await make()
        const t = tenantOf()
        const stores = [store, await another(), await another()]
        const runs = Array.from({ length: 24 }, () => ofJob(t, "one"))
        const limits = { tenant: 5, job: 3 }
        const answers = await Promise.all(runs.map((r, i) => run(stores[i % 3]!.askTurn(r, limits))))
        expect(answers.filter((a) => a === "granted").length).toBeLessThanOrEqual(3)
        const going = async () => (await run(store.listUnendedRuns(t))).filter((r) => r.status === "running")
        for (let left = 24; left > 0;) {
          const now = await going()
          expect(now).toHaveLength(Math.min(3, left))
          await Promise.all(now.map((r, i) =>
            run(Effect.andThen(
              stores[i % 3]!.upsertRun({ ...r, status: "succeeded", outcome: "succeeded" }),
              stores[i % 3]!.grantTurns(t, 5)
            ))
          ))
          left -= now.length
        }
        expect(await run(store.listWaitingTenants())).toEqual([])
      })
    })

    it("keeps whether a run is a trial", async () => {
      const { store } = await make()
      const t = tenantOf()
      const trial = mkRun(t, { trial: true })
      await run(store.upsertRun(trial))
      await run(store.upsertRun({ ...trial, status: "succeeded", outcome: "would_write" }))
      expect(await run(store.getRun(trial.id))).toMatchObject({ trial: true, outcome: "would_write" })
      const plain = mkRun(t)
      await run(store.upsertRun(plain))
      expect(await run(store.getRun(plain.id))).toEqual(plain) // no trial field at all
    })

    it("lists the runs of every tenant that have not ended", async () => {
      const { store } = await make()
      const a = mkApproval(tenantOf())
      const run1 = {
        id: a.runId,
        tenant: a.tenant,
        agentId: "agent",
        status: "running" as const,
        startedAt: "2026-12-12T10:00:00.000Z",
        requester: "dave",
        summary: {}
      }
      await run(store.upsertRun(run1))
      const unended = async (tenant?: typeof a.tenant) =>
        (await run(store.listUnendedRuns(tenant))).filter((r) => r.id === run1.id)
      expect(await unended()).toMatchObject([{ status: "running" }])
      expect(await run(store.listUnendedRuns(a.tenant))).toMatchObject([{ id: run1.id }])
      expect(await run(store.listUnendedRuns(tenantOf()))).toEqual([])
      await run(store.upsertRun({ ...run1, status: "failed", outcome: "escalated" }))
      expect([await unended(), await unended(a.tenant)]).toEqual([[], []])
    })

    it("counts what one requester has going: a team as one, nobody else's, and no run that has ended", async () => {
      const { store } = await make()
      const [t, other] = [tenantOf(), tenantOf()]
      const hook = "hook:tickets"
      const count = () => run(store.countUnendedRuns(t, hook))
      expect(await count()).toBe(0)
      const lead = mkRun(t, { requester: hook })
      const waiting = mkRun(t, { requester: hook, status: "waiting_approval" })
      await run(store.upsertRun(lead))
      await run(store.insertRunIfAbsent(waiting))
      await run(store.upsertRun(mkRun(t, { requester: hook, parent: lead.id })))
      await run(store.upsertRun(mkRun(t, { requester: `${hook}-2` })))
      await run(store.upsertRun(mkRun(other, { requester: hook })))
      for (const status of ["succeeded", "failed", "cancelled"] as const) {
        await run(store.upsertRun(mkRun(t, { requester: hook, status, outcome: "succeeded" })))
      }
      expect(await count()).toBe(2)
      await run(store.upsertRun({ ...waiting, status: "succeeded", outcome: "succeeded" }))
      expect(await count()).toBe(1)
    })
  })

  describe("ApprovalStore", () => {
    it("inserts an approval once and never reopens a decided one", async () => {
      const { store } = await make()
      const a = mkApproval(tenantOf())
      expect(await run(store.insertApprovalIfAbsent(a))).toBe(true)
      expect(await run(store.getApproval(a.id))).toEqual({ ...a, askedAt: expect.any(String) })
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

    it("lists a decision as undelivered until it is marked", async () => {
      const { store } = await make()
      const a = mkApproval(tenantOf())
      await run(store.insertApprovalIfAbsent(a))
      const waiting = async () => (await run(store.listUndelivered())).filter((x) => x.id === a.id)
      expect(await waiting()).toEqual([])
      await run(
        store.decideApproval({ ...a, status: "approved", decidedBy: "alice", decidedAt: "2026-12-12T10:05:00.000Z" })
      )
      expect(await waiting()).toMatchObject([{ status: "approved", decidedBy: "alice" }])
      await run(store.markDelivered(a.id))
      expect(await waiting()).toEqual([])
    })

    it("lets exactly one of two concurrent deciders win", async () => {
      const { store } = await make()
      const a = mkApproval(tenantOf())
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
      const t = tenantOf()
      const pending = mkApproval(t),
        done = mkApproval(t, { status: "approved", decidedBy: "alice", decidedAt: "2026-12-12T10:05:00.000Z" })
      await run(store.insertApprovalIfAbsent(pending))
      await run(store.insertApprovalIfAbsent(done))
      await run(store.insertApprovalIfAbsent(mkApproval(tenantOf())))
      expect((await run(store.listApprovals(t))).map((a) => a.id).sort()).toEqual([pending.id, done.id].sort())
      expect((await run(store.listApprovals(t, "pending"))).map((a) => a.id)).toEqual([pending.id])
    })

    it("lists what can still be decided first, then the last decided, and no question of a run that has ended", async () => {
      const { store } = await make()
      const t = tenantOf()
      const at = (minute: number) => new Date(Date.UTC(2026, 11, 12, 10, minute)).toISOString()
      const decided = [3, 1, 2].map((m) => mkApproval(t, { status: "approved", decidedBy: "alice", decidedAt: at(m) }))
      const [open, unheard, late] = [mkApproval(t), mkApproval(t), mkApproval(t)]
      for (const a of [...decided, open, unheard, late]) await run(store.insertApprovalIfAbsent(a))
      const report = (a: Approval, status: "running" | "failed") =>
        run(store.upsertRun({
          id: a.runId,
          tenant: t,
          agentId: "agent",
          status,
          startedAt: at(0),
          requester: "dave",
          summary: {}
        }))
      await report(open, "running")
      await report(late, "failed")
      const listed = (await run(store.listApprovals(t))).map((a) => a.id)
      // The run nobody has reported may still be going.
      expect(new Set(listed.slice(0, 2))).toEqual(new Set([open.id, unheard.id]))
      expect(listed.slice(2)).toEqual([decided[0]!.id, decided[2]!.id, decided[1]!.id])
      expect((await run(store.listApprovals(t, "pending"))).map((a) => a.id)).not.toContain(late.id)
    })

    it("lists first the approval whose time is up first, whatever was asked before", async () => {
      const { store } = await make()
      const t = tenantOf()
      const hour = 3_600_000
      const [week, unknown, soon, day] = [
        mkApproval(t, { waitMs: 7 * 24 * hour }),
        mkApproval(t),
        mkApproval(t, { waitMs: hour }),
        mkApproval(t, { waitMs: 24 * hour })
      ]
      for (const a of [week, unknown, soon, day]) await run(store.insertApprovalIfAbsent(a))
      const listed = await run(store.listApprovals(t, "pending"))
      // One of a worker of before, which does not say: it may be up at any moment.
      expect(listed.map((a) => a.id)).toEqual([unknown.id, soon.id, day.id, week.id])
      expect(listed.map((a) => a.waitMs)).toEqual([undefined, hour, 24 * hour, 7 * 24 * hour])
      // An answer keeps both, for how long it took.
      await run(
        store.decideApproval({ ...soon, status: "approved", decidedBy: "alice", decidedAt: "2026-12-12T10:05:00.000Z" })
      )
      expect(await run(store.getApproval(soon.id))).toMatchObject({ waitMs: hour, askedAt: listed[1]!.askedAt })
    })

    it("lists what a tenant's channel was not told of, while it can still be answered", async () => {
      const { store } = await make()
      const [t, other] = [tenantOf(), tenantOf()]
      const [later, soon, answered] = [
        mkApproval(t, { waitMs: 7_200_000 }),
        mkApproval(t, { waitMs: 60_000 }),
        mkApproval(t)
      ]
      for (const a of [later, soon, answered, mkApproval(other)]) await run(store.insertApprovalIfAbsent(a))
      const untold = async () => (await run(store.listUntoldApprovals(t))).map((a) => a.id)
      await run(
        store.decideApproval({
          ...answered,
          status: "rejected",
          decidedBy: "alice",
          decidedAt: "2026-12-12T10:05:00.000Z"
        })
      )
      expect(await untold()).toEqual([soon.id, later.id])
      await run(store.approvalsTold([soon.id]))
      await run(store.approvalsTold([]))
      expect(await untold()).toEqual([later.id])
      // Told of is not answered.
      expect((await run(store.listApprovals(t, "pending"))).map((a) => a.id)).toEqual([soon.id, later.id])
      await run(store.approvalsTold([later.id, soon.id]))
      expect(await untold()).toEqual([])
      expect(await run(store.listUntoldApprovals(other))).toHaveLength(1)
    })

    it("counts by tenant what a channel should have been told of by now", async () => {
      const { store } = await make()
      const [t, other, none, left] = [tenantOf(), tenantOf(), tenantOf(), tenantOf()]
      const [first, second, told] = [mkApproval(t), mkApproval(t), mkApproval(t)]
      const ended = mkRun(t, { status: "failed", outcome: "escalated" })
      await run(store.upsertRun(ended))
      for (const a of [first, second, told, mkApproval(t, { runId: ended.id }), mkApproval(other), mkApproval(left)]) {
        await run(store.insertApprovalIfAbsent(a))
      }
      await run(store.approvalsTold([told.id]))
      const since = (await run(store.getApproval(first.id)))!.askedAt
      const counted = async (ms: number) =>
        [...await run(store.countUntoldApprovals([t, other, none], ms))].sort((a, b) => b.untold - a.untold)
      expect(await counted(0)).toEqual([
        { tenant: t, untold: 2, since },
        { tenant: other, untold: 1, since: expect.any(String) }
      ])
      expect(await counted(3_600_000)).toEqual([]) // none waits that long yet
      expect(await run(store.countUntoldApprovals([], 0))).toEqual([])
    })

    it("lists the approvals of one run", async () => {
      const { store } = await make()
      const t = tenantOf(), runId = runOf()
      const first = mkApproval(t, { runId }), second = mkApproval(t, { runId })
      await run(store.insertApprovalIfAbsent(first))
      await run(store.insertApprovalIfAbsent(second))
      await run(store.insertApprovalIfAbsent(mkApproval(t)))
      expect((await run(store.listRunApprovals(runId))).map((a) => a.id).sort()).toEqual([first.id, second.id].sort())
    })
  })

  describe("AuditStore", () => {
    it("appends an audit entry once however many try at the same time", async () => {
      const { store } = await make()
      const id = runOf()
      const entry = {
        runId: id,
        ts: "2026-12-12T10:00:00.000Z",
        step: "approval.decided",
        outcome: "approved by alice"
      }
      // Connections open first, so the twelve really overlap (a pool opens them one by one otherwise).
      await Promise.all(Array.from({ length: 10 }, () => run(store.listAudit(id))))
      const wrote = await Promise.all(Array.from({ length: 12 }, () => run(store.appendAuditOnce(entry))))
      expect(wrote.filter(Boolean)).toHaveLength(1)
      expect(await run(store.listAudit(id))).toHaveLength(1)
    })

    it("tells an entry apart by its run, step, time and words", async () => {
      const { store } = await make()
      const id = runOf()
      const decided = (ts: string, outcome: string) => ({ runId: id, ts, step: "approval.decided", outcome })
      expect(await run(store.appendAuditOnce(decided("2026-12-12T10:00:01.000Z", "approved by alice")))).toBe(true)
      expect(await run(store.appendAuditOnce(decided("2026-12-12T10:00:01.000Z", "approved by alice")))).toBe(false)
      expect(await run(store.appendAuditOnce(decided("2026-12-12T10:00:02.000Z", "approved by alice")))).toBe(true)
      expect(await run(store.appendAuditOnce(decided("2026-12-12T10:00:01.000Z", "rejected by bob")))).toBe(true)
      expect(
        await run(
          store.appendAuditOnce({ ...decided("2026-12-12T10:00:01.000Z", "approved by alice"), runId: runOf() })
        )
      )
        .toBe(true) // another run
      expect(await run(store.listAudit(id))).toHaveLength(3)
    })

    it("appends audit entries in order per run", async () => {
      const { store } = await make()
      const runId = runOf()
      for (const step of ["a", "b", "c"]) {
        await run(store.appendAudit({ runId, ts: "2026-12-12T10:00:00.000Z", step, outcome: "ok" }))
      }
      expect((await run(store.listAudit(runId))).map((e) => e.step)).toEqual(["a", "b", "c"])
      expect(await run(store.listAudit(runOf()))).toEqual([])
    })
  })

  describe("StatsStore", () => {
    const at = (day: number, seconds = 0) => new Date(Date.UTC(2026, 10, day) + seconds * 1000).toISOString()
    const bounds = [at(1), at(2), at(3), at(4)]
    const usage = (model: string, calls: number, inputTokens: number, outputTokens: number) => ({
      provider: "anthropic",
      model,
      calls,
      inputTokens,
      outputTokens
    })
    const none = { asked: 0, approved: 0, rejected: 0, expired: 0 }
    const j1 = `j1-${id()}`

    /** Three days of a tenant: two runs of a job, one of them a team's; a trial; one still going; and what is not asked for. */
    const threeDays = async () => {
      const made = await make()
      const { asBefore, store } = made
      const tenant = tenantOf()
      const add = async (r: Run, seconds?: number, used: ReturnType<typeof usage>[] = [], asked: string[] = []) => {
        await run(store.upsertRun(r))
        return () =>
          seconds === undefined ? Promise.resolve() : run(store.countRun(r.id, {
            lastAt: new Date(Date.parse(r.startedAt) + seconds * 1000).toISOString(),
            usage: used,
            asked: asked.map((approvalId) => ({
              approvalId,
              at: new Date(Date.parse(r.startedAt) + 10_000).toISOString()
            }))
          }))
      }
      const done = { status: "succeeded", outcome: "succeeded" } as const
      const first = mkRun(tenant, { id: manualRunId(jobId(j1), id()), agentId: "a", startedAt: at(1, 100), ...done })
      const lead = mkRun(tenant, {
        id: manualRunId(jobId(j1), id()),
        agentId: "a",
        startedAt: at(1, 200),
        status: "failed",
        outcome: "escalated"
      })
      const member = mkRun(tenant, {
        id: toRunId(`${lead.id}.1.0`),
        parent: lead.id,
        agentId: "b",
        startedAt: at(1, 210),
        ...done
      })
      const trial = mkRun(tenant, { agentId: "a", startedAt: at(2), trial: true, ...done, outcome: "would_write" })
      const approvals = [
        mkApproval(tenant, { runId: lead.id }),
        mkApproval(tenant, { runId: lead.id }),
        mkApproval(tenant, { runId: lead.id })
      ]
      const count = [
        await add(first, 60, [usage("m1", 2, 200, 20)]),
        await add(lead, 120, [usage("m1", 1, 50, 5)], approvals.map((a) => a.id)),
        await add(member, 30, [usage("m2", 1, 1000, 100)]),
        await add(trial, 10, [usage("m1", 1, 7, 7)]),
        await add(mkRun(tenant, { agentId: "a", startedAt: at(3, 5) })),
        await add(mkRun(tenant, { agentId: "a", startedAt: at(0, 86_399), ...done }), 1, [usage("m1", 1, 9, 9)]),
        await add(mkRun(tenant, { agentId: "a", startedAt: at(4), ...done }), 1, [usage("m1", 1, 9, 9)]),
        await add(mkRun(tenantOf(), { agentId: "a", startedAt: at(1), ...done }), 1, [usage("m1", 1, 9, 9)])
      ]
      for (const a of approvals) await run(store.insertApprovalIfAbsent(a))
      await run(store.decideApproval({ ...approvals[0]!, status: "approved", decidedBy: "x", decidedAt: at(1, 240) }))
      await run(store.decideApproval({ ...approvals[1]!, status: "rejected", decidedBy: "x", decidedAt: at(1, 220) }))
      await asBefore()
      return { ...made, tenant, count: () => Promise.all(count.map((f) => f())), first, lead, member }
    }

    it("counts runs by how they ended, how long they took, what they used, and approvals", async () => {
      const { count, store, tenant } = await threeDays()
      await count()
      const stats = await run(store.readStats({ tenant, bounds, trials: false }))
      const day1 = {
        ends: { succeeded: 1, escalated: 1 },
        seconds: { median: 90, p95: 117 },
        inputTokens: 1250,
        outputTokens: 125,
        approvals: { asked: 3, approved: 1, rejected: 1, expired: 1, seconds: 20 }
      }
      const nothing = { ends: {}, inputTokens: 0, outputTokens: 0, approvals: none }
      expect(stats).toEqual({
        slots: [day1, nothing, { ...nothing, ends: { open: 1 } }],
        total: { ...day1, ends: { succeeded: 1, escalated: 1, open: 1 } },
        jobs: [
          { id: j1, ends: day1.ends, seconds: day1.seconds, inputTokens: 1250, outputTokens: 125 },
          { id: "", ends: { open: 1 }, inputTokens: 0, outputTokens: 0 }
        ],
        agents: [
          {
            id: "a",
            ends: { succeeded: 1, escalated: 1, open: 1 },
            seconds: day1.seconds,
            inputTokens: 250,
            outputTokens: 25
          },
          { id: "b", ends: { succeeded: 1 }, seconds: { median: 30, p95: 30 }, inputTokens: 1000, outputTokens: 100 }
        ],
        models: [usage("m2", 1, 1000, 100), usage("m1", 3, 250, 25)]
      })
    })

    it("counts one job, one agent also as a member of a team, and trials when they are asked for", async () => {
      const { count, store, tenant } = await threeDays()
      await count()
      const read = (q: { job?: string; agent?: string; trials?: boolean }) =>
        run(store.readStats({ tenant, bounds, trials: false, ...q }))
      expect((await read({ job: j1 })).total).toMatchObject({ ends: { succeeded: 1, escalated: 1 }, inputTokens: 1250 })
      expect((await read({ job: "" })).total).toMatchObject({ ends: { open: 1 }, inputTokens: 0, approvals: none })
      expect((await read({ agent: "b" })).total).toMatchObject({ ends: { succeeded: 1 }, inputTokens: 1000 })
      expect((await read({ job: "no-such-job" })).total).toMatchObject({ ends: {}, inputTokens: 0 })
      const all = await read({ trials: true })
      expect(all.slots[1]).toMatchObject({ ends: { would_write: 1 }, seconds: { median: 10, p95: 10 }, inputTokens: 7 })
    })

    it("counts a run once, only when it has ended, and says from when on all are counted", async () => {
      const { count, first, lead, member, store, tenant } = await threeDays()
      const read = () => run(store.readStats({ tenant, bounds, trials: false }))
      const mine = async () => {
        const ids: string[] = [first.id, lead.id, member.id]
        return (await run(store.listUncounted(1000))).filter((r) => ids.includes(r))
      }
      expect(await mine()).toEqual([member.id, lead.id, first.id]) // the newest first
      expect((await read()).completeFrom).toBe(at(4)) // the newest that has ended
      await count()
      expect(await mine()).toEqual([])
      const before = await read()
      expect(before.completeFrom).toBeUndefined()
      await run(store.countRun(first.id, { lastAt: at(3), usage: [usage("m1", 9, 9, 9)], asked: [] }))
      expect(await read()).toEqual(before)
      const going = mkRun(tenant, { startedAt: at(1) })
      await run(store.upsertRun(going))
      await run(store.countRun(going.id, { usage: [usage("m1", 9, 9, 9)], asked: [] }))
      expect((await read()).total.inputTokens).toBe(before.total.inputTokens)
    })

    it("knows when a run ends, waits half a minute with its record, and lets a tenant be that is being moved", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const r = mkRun(tenant, { startedAt: new Date(Date.now() - 60_000).toISOString() })
      await run(store.upsertRun(r))
      await run(store.upsertRun({ ...r, status: "succeeded", outcome: "succeeded" }))
      const now = Date.now()
      const around = [now - 3_600_000, now + 3_600_000].map((ms) => new Date(ms).toISOString())
      const read = async () =>
        (await run(store.readStats({ tenant, bounds: around, trials: false }))).total.seconds?.median
      expect(await read()).toBeGreaterThan(59)
      expect(await read()).toBeLessThan(75)
      expect(await run(store.listUncounted(1000))).not.toContain(r.id)
      const moved = mkRun(tenantOf(), { startedAt: at(1), status: "succeeded" })
      await run(store.upsertRun(moved))
      await run(store.setMove(undefined, { tenant: moved.tenant, state: "paused", since: at(1), schedules: {} }))
      await run(store.countRun(moved.id, { usage: [usage("m1", 1, 9, 9)], asked: [] }))
      const theirs = { tenant: moved.tenant, bounds, trials: false }
      expect((await run(store.readStats(theirs))).total).toMatchObject({ ends: { succeeded: 1 }, inputTokens: 0 })
    })
  })

  describe("OutboxStore", () => {
    const kinds = async (store: Store) => (await run(store.pendingEvents(100))).map((e) => e.event._tag)

    it("keeps the events of a write with it: a run begins and ends, once each, however often it is reported", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const r = mkRun(tenant)
      await run(store.insertRunIfAbsent(r))
      await run(store.insertRunIfAbsent(r)) // not written: no event
      await run(store.upsertRun({ ...r, summary: { orderId: "o-2" } })) // changes neither
      await run(store.upsertRun({ ...r, status: "succeeded", outcome: "done" }))
      await run(store.upsertRun({ ...r, status: "succeeded", outcome: "done" })) // the same end again
      await run(store.upsertRun({ ...r, status: "running" })) // refused: an ended run is not reopened
      expect(await kinds(store)).toEqual(["RunStarted", "RunEnded"])
      const ids = (await run(store.pendingEvents(100))).map((e) => e.event.id)
      expect(ids).toEqual([`run-started:${r.id}`, `run-ended:${r.id}`])
    })

    it("says a run that is first reported at its end began and ended", async () => {
      const { store } = await make()
      await run(store.upsertRun(mkRun(tenantOf(), { status: "failed", outcome: "escalated" })))
      expect(await kinds(store)).toEqual(["RunStarted", "RunEnded"])
    })

    it("keeps an approval's request and its decision, and no decision that lost", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const a = mkApproval(tenant)
      await run(store.insertApprovalIfAbsent(a))
      await run(store.insertApprovalIfAbsent(a))
      expect(await run(store.decideApproval({ ...a, status: "approved", decidedBy: "alice" }))).toBe(true)
      expect(await run(store.decideApproval({ ...a, status: "rejected", decidedBy: "bob" }))).toBe(false)
      const events = (await run(store.pendingEvents(100))).map((e) => e.event)
      expect(events.map((e) => e._tag)).toEqual(["ApprovalRequested", "ApprovalDecided"])
      expect(events[1]).toMatchObject({ decision: "approved", decidedBy: "alice", tenant })
    })

    it("leaves out what was delivered, counts a failure, and offers one that failed too often last", async () => {
      const { store, rewind } = await make()
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      const [first, second] = await run(store.pendingEvents(100))
      expect(first!.seq).toBeLessThan(second!.seq)
      await run(store.eventDelivered(first!.event.id))
      expect((await run(store.pendingEvents(100))).map((e) => e.event.id)).toEqual([second!.event.id])
      for (let i = 0; i < MAX_DELIVERY_ATTEMPTS - 1; i++) {
        await run(store.eventFailed(second!.event.id))
        await rewind()
      }
      expect(await run(store.pendingEvents(100))).toMatchObject([{ parked: false }])
      expect(await run(store.eventFailed(second!.event.id))).toBe(MAX_DELIVERY_ATTEMPTS)
      expect(await run(store.pendingEvents(100))).toHaveLength(0)
      await rewind()
      const third = mkRun(tenantOf())
      await run(store.insertRunIfAbsent(third))
      expect(await run(store.pendingEvents(100))).toMatchObject([
        { event: { id: `run-started:${third.id}` }, parked: false },
        { event: { id: second!.event.id }, parked: true }
      ])
    })

    it("does not offer a failed event again until its wait is over", async () => {
      const { store, rewind } = await make()
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      const [e] = await run(store.pendingEvents(10))
      expect(await run(store.eventFailed(e!.event.id))).toBe(1)
      expect(await run(store.pendingEvents(10))).toHaveLength(0)
      await rewind()
      expect(await run(store.pendingEvents(10))).toHaveLength(1)
    })

    it("holds a run's later events behind one that is waiting or parked", async () => {
      const { store, rewind } = await make()
      const r = mkRun(tenantOf())
      await run(store.insertRunIfAbsent(r))
      await run(store.upsertRun({ ...r, status: "succeeded", outcome: "done" }))
      expect(await kinds(store)).toEqual(["RunStarted", "RunEnded"])
      await run(store.eventFailed(`run-started:${r.id}`)) // RunStarted waits for its back-off
      expect(await kinds(store)).toEqual([])
      await rewind()
      expect(await kinds(store)).toEqual(["RunStarted", "RunEnded"])
      const parked = await run(store.countParkedEvents())
      for (let failures = 1; failures < MAX_DELIVERY_ATTEMPTS;) {
        expect(await run(store.countParkedEvents())).toBe(parked)
        failures = await run(store.eventFailed(`run-started:${r.id}`))
      }
      expect(await run(store.countParkedEvents())).toBe(parked + 1)
      expect(await kinds(store)).toEqual([])
      await rewind()
      expect(await kinds(store)).toEqual(["RunStarted"]) // one more try, and RunEnded stays behind it
      await run(store.eventDelivered(`run-started:${r.id}`))
      expect(await kinds(store)).toEqual(["RunEnded"])
      expect(await run(store.countParkedEvents())).toBe(parked)
    })

    it("does not hold one run's events behind another's", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const a = mkRun(tenant)
      const b = mkRun(tenant)
      await run(store.insertRunIfAbsent(a))
      await run(store.insertRunIfAbsent(b))
      await run(store.eventFailed(`run-started:${a.id}`))
      expect((await run(store.pendingEvents(10))).map((e) => e.event.id)).toEqual([`run-started:${b.id}`])
    })

    it("remembers which handler took an event, once", async () => {
      const { store } = await make()
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      const [e] = await run(store.pendingEvents(10))
      await run(store.eventTaken(e!.event.id, "chat"))
      await run(store.eventTaken(e!.event.id, "chat"))
      await run(store.eventTaken(e!.event.id, "log"))
      expect((await run(store.pendingEvents(10)))[0]?.takenBy.slice().sort()).toEqual(["chat", "log"])
    })

    it("says an approval that is first reported decided was asked for and decided", async () => {
      const { store } = await make()
      await run(store.insertApprovalIfAbsent(mkApproval(tenantOf(), { status: "approved", decidedBy: "alice" })))
      expect(await kinds(store)).toEqual(["ApprovalRequested", "ApprovalDecided"])
    })

    it("takes away what was delivered before a time, and nothing else", async () => {
      const { store } = await make()
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      await run(store.insertRunIfAbsent(mkRun(tenantOf())))
      const [first] = await run(store.pendingEvents(10))
      await run(store.eventDelivered(first!.event.id))
      expect(await run(store.pruneEvents("2000-01-01T00:00:00.000Z"))).toBe(0)
      expect(await run(store.pruneEvents("2999-01-01T00:00:00.000Z"))).toBe(1)
      expect(await run(store.pendingEvents(10))).toHaveLength(1)
    })

    it("parks a row that does not read, goes on with the others, and offers it once it reads", async () => {
      const { store, sql, rewind } = await make()
      if (!sql) return
      const other = mkRun(tenantOf())
      await sql("INSERT INTO outbox (id, tenant, doc) VALUES ('new-kind', 't', '{\"_tag\":\"NotKnownYet\"}')")
      await run(store.insertRunIfAbsent(other))
      expect(await kinds(store)).toEqual(["RunStarted"])
      expect(await run(store.pendingEvents(10))).toHaveLength(1)
      expect(await run(store.countParkedEvents())).toBe(1)
      await run(store.eventDelivered(`run-started:${other.id}`))
      // As when an upgrade is over: the API that asks now knows this kind.
      await sql("UPDATE outbox SET doc = (SELECT doc FROM outbox WHERE id <> 'new-kind') WHERE id = 'new-kind'")
      expect(await kinds(store)).toEqual([])
      await rewind()
      expect(await kinds(store)).toEqual(["RunStarted"])
    })

    it("keeps a write and its events together or not at all", async () => {
      const { store, sql } = await make()
      if (!sql) return // the memory adapter has one step to take, so nothing to cut it apart
      await sql("ALTER TABLE outbox RENAME TO outbox_away")
      const r = mkRun(tenantOf())
      await expect(run(store.insertRunIfAbsent(r))).rejects.toBeDefined()
      await sql("ALTER TABLE outbox_away RENAME TO outbox")
      expect(await run(store.getRun(r.id))).toBeUndefined()
    })

    it("keeps ids, statuses and amounts, not what a run or an approval held", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      await run(store.insertRunIfAbsent(mkRun(tenant, { summary: { orderId: "SECRET-ORDER" } })))
      await run(store.insertApprovalIfAbsent(mkApproval(tenant, { summary: { orderId: "SECRET-ORDER" } })))
      expect(JSON.stringify(await run(store.pendingEvents(100)))).not.toContain("SECRET-ORDER")
    })
  })

  describe("LockStore", () => {
    const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
    /** Work that says when it is inside, and fails the test if two are inside at once. */
    const guarded = (state: { inside: number; most: number }) =>
      Effect.gen(function*() {
        state.inside += 1
        state.most = Math.max(state.most, state.inside)
        yield* Effect.sleep("15 millis")
        state.inside -= 1
        return "done" as const
      })

    it("runs the work of one key one at a time", async () => {
      const { store } = await make()
      const state = { inside: 0, most: 0 }
      const out = await Promise.all(Array.from({ length: 8 }, () => run(store.withLock("k", guarded(state)))))
      expect(out).toEqual(new Array(8).fill("done"))
      expect(state.most).toBe(1)
    })

    it("is still there when a decorator wraps the store (they spread it, which leaves methods behind)", async () => {
      const { store } = await make()
      expect(await run(withAuditLog(store).withLock("k", Effect.succeed("wrapped")))).toBe("wrapped")
    })

    it("runs the work of different keys together", async () => {
      const { store } = await make()
      const state = { inside: 0, most: 0 }
      // Each holds until all three are inside (or a few seconds pass), so a slow connection cannot hide an overlap.
      const together = (k: string) =>
        store.withLock(
          k,
          Effect.gen(function*() {
            state.inside += 1
            state.most = Math.max(state.most, state.inside)
            for (let i = 0; i < 200 && state.inside < 3; i++) yield* Effect.sleep("25 millis")
            state.inside -= 1
          })
        )
      await Promise.all(["a", "b", "c"].map((k) => run(together(k))))
      expect(state.most).toBe(3)
    })

    it("holds two API instances apart", async () => {
      const { store, another } = await make()
      const second = await another()
      const state = { inside: 0, most: 0 }
      const stores = [store, second]
      await Promise.all(Array.from({ length: 10 }, (_, i) => run(stores[i % 2]!.withLock("k", guarded(state)))))
      expect(state.most).toBe(1)
    })

    it("lets go when the work fails, and when it is interrupted", async () => {
      const { store, another } = await make()
      const second = await another()
      await expect(run(store.withLock("k", Effect.fail("broken")))).rejects.toBeDefined()
      expect(await run(second.withLock("k", Effect.succeed("after a failure")))).toBe("after a failure")
      const interrupted = run(store.withLock("k", Effect.never).pipe(Effect.timeout("100 millis"), Effect.option))
      expect((await interrupted)._tag).toBe("None")
      expect(await run(second.withLock("k", Effect.succeed("after an interruption")))).toBe("after an interruption")
    })

    it("runs work only if the lock is free, and says so when it is not", async () => {
      const { store, another } = await make()
      const second = await another()
      const holder = run(store.withLock("sweep", Effect.sleep("300 millis")))
      await pause(60)
      const skipped = await run(second.withLockIfFree("sweep", Effect.succeed("ran")))
      expect(skipped._tag).toBe("None")
      const here = await run(store.withLockIfFree("sweep", Effect.succeed("ran")))
      expect(here._tag).toBe("None") // the same process does not run it twice either
      await holder
      const free = await run(second.withLockIfFree("sweep", Effect.succeed("ran")))
      expect(free._tag === "Some" && free.value).toBe("ran")
    })

    it("lets one of several instances run a sweep, and the next one take over", async () => {
      const { store, another } = await make()
      const others = [await another(), await another()]
      const all = [store, ...others]
      const ran: number[] = []
      const tick = (who: number) =>
        run(
          all[who]!.withLockIfFree(
            "sweep",
            Effect.sleep("80 millis").pipe(Effect.tap(() => Effect.sync(() => ran.push(who))))
          )
        )
      // Three at once: one runs it.
      const first = await Promise.all([0, 1, 2].map(tick))
      expect(first.filter((r) => r._tag === "Some")).toHaveLength(1)
      expect(ran).toHaveLength(1)
      // The one that ran has finished (or stopped): another gets it at its next tick.
      const next = await tick(1)
      expect(next._tag).toBe("Some")
    })

    it("refuses a lock asked for while holding one: under load the holders would wait for each other", async () => {
      const { store } = await make()
      const inner = store.withLock("b", Effect.succeed("both"))
      const said = "lock b asked for while holding a"
      await expect(run(store.withLock("a", inner))).rejects.toThrow(said)
      await expect(run(store.withLockIfFree("a", inner))).rejects.toThrow(said)
      // One after the other is no trouble, and neither is a sweep that skips when its turn is taken.
      const after = Effect.andThen(store.withLock("a", Effect.void), store.withLock("b", Effect.succeed("later")))
      expect(await run(after)).toBe("later")
      expect((await run(store.withLock("a", store.withLockIfFree("b", Effect.succeed(1)))))._tag).toBe("Some")
    })

    it("lets a waiter give up", async () => {
      const { store, another } = await make()
      const second = await another()
      const holder = run(store.withLock("k", Effect.sleep("400 millis")))
      await pause(50)
      const waited = await run(
        second.withLock("k", Effect.succeed("late")).pipe(Effect.timeout("100 millis"), Effect.option)
      )
      expect(waited._tag).toBe("None")
      await holder
    })

    it("does not use up the pool with waiters: the holder can still use the store", async () => {
      const { store, another } = await make()
      const small = await another(4) // four connections, and twelve callers over six keys: at most three locks at once
      const inside = (n: number) =>
        small.withLock(
          `k${n % 6}`,
          small.getRun(toRunId(`not-there-${n}`)).pipe(Effect.andThen(Effect.sleep("10 millis")))
        )
      await Promise.all(Array.from({ length: 12 }, (_, i) => run(inside(i))))
      void store
    })
  })

  describe("LedgerStore", () => {
    it("claims a write once, per tenant, and keeps its first answer", async () => {
      const { store } = await make()
      const [tenant, other] = [tenantOf(), tenantOf()]
      const write = { tenant, key: id(), runId: id(), tool: "pay.write" }
      const both = await Promise.all([run(store.claimWrite(write)), run(store.claimWrite(write))])
      expect(both.map((c) => c.state).sort()).toEqual(["claimed", "pending"])
      expect(await run(store.claimWrite({ ...write, tenant: other }))).toEqual({ state: "claimed" })
      await run(store.completeWrite(tenant, write.key, { text: "first" }))
      await run(store.completeWrite(tenant, write.key, { text: "second" }))
      expect(await run(store.claimWrite(write))).toEqual({ state: "done", result: { text: "first" } })
      expect(await run(store.claimWrite({ ...write, tenant: other }))).toEqual({ state: "pending" })
    })
  })

  describe("DefinitionStore", () => {
    it("saves console agents per tenant, and a console job id once across tenants", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf(), name = jobId(id())
      const agent = {
        tenant,
        id: "helper",
        spec: {
          id: "helper",
          name: "Helper",
          description: "",
          riskTier: "standard" as const,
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
      expect(await run(store.getJobDefinition(name))).toEqual(job)
      expect(await run(store.getJobDefinition(`${name}-not`))).toBeUndefined()
      // The keys bound to it alone go with it, and no others.
      const bound = (over: object) => ({
        tenant,
        level: "job" as const,
        scopeId: name as string,
        slot: "db.shop",
        secret: "shop-reader",
        allowOverride: false,
        setBy: "mia",
        setAt: "2026-12-13T10:00:00.000Z",
        ...over
      })
      const others = [bound({ scopeId: "another" }), bound({ level: "team" })]
      for (const b of [bound({}), ...others, bound({ tenant: other })]) await run(store.putBinding(b))
      await run(store.deleteJobDefinition(other, name)) // another tenant's: nothing happens
      expect(await run(store.listJobDefinitions(tenant))).toHaveLength(1)
      expect(await run(store.listBindings(tenant))).toHaveLength(3)
      await run(store.deleteJobDefinition(tenant, name))
      expect(await run(store.listJobDefinitions(tenant))).toEqual([])
      const left = await run(store.listBindings(tenant))
      expect(left).toHaveLength(2)
      expect(left).toEqual(expect.arrayContaining(others))
    })

    it("keeps console skills by tenant, and saves one again only where it exists", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const saved = {
        tenant,
        id: "tone",
        skill: { id: "tone", description: "How to write", text: "Plainly." },
        createdBy: "carol",
        createdAt: "2026-12-17T10:00:00.000Z"
      }
      expect(await run(store.updateSkillDefinition(saved))).toBe(false) // nothing is made
      expect(await run(store.insertSkillDefinition(saved))).toBe(true)
      expect(await run(store.insertSkillDefinition(saved))).toBe(false)
      expect(await run(store.insertSkillDefinition({ ...saved, tenant: other }))).toBe(true)
      const changed = {
        ...saved,
        skill: { ...saved.skill, text: "Briefly." },
        updatedBy: "carol",
        updatedAt: "2026-12-17T11:00:00.000Z"
      }
      expect(await run(store.updateSkillDefinition(changed))).toBe(true)
      expect(await run(store.listSkillDefinitions(tenant))).toEqual([changed])
      await run(store.deleteSkillDefinition(tenant, "tone"))
      expect(await run(store.listSkillDefinitions(tenant))).toEqual([])
      expect(await run(store.listSkillDefinitions(other))).toHaveLength(1)
    })

    it("keeps remote agents added in the console by tenant, with a secret or without one", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const peer = {
        id: "forecast",
        card: "https://agents.example.com/card",
        skill: "forecast",
        description: "Forecasts demand",
        classification: "internal" as const,
        capability: "forecast.ask",
        timeoutSeconds: 600
      }
      const saved = { tenant, id: "forecast", peer, createdBy: "carol", createdAt: "2027-01-01T10:00:00.000Z" }
      expect(await run(store.updatePeerDefinition(saved))).toBe(false) // nothing is made
      expect(await run(store.insertPeerDefinition(saved))).toBe(true)
      expect(await run(store.insertPeerDefinition(saved))).toBe(false)
      expect(await run(store.insertPeerDefinition({ ...saved, tenant: other }))).toBe(true)
      expect(await run(store.listPeerDefinitions(tenant))).toEqual([saved])
      const changed = {
        ...saved,
        peer: { ...peer, secret: "a2a-forecast" },
        updatedBy: "carol",
        updatedAt: "2027-01-01T11:00:00.000Z"
      }
      expect(await run(store.updatePeerDefinition(changed))).toBe(true)
      expect(await run(store.listPeerDefinitions(tenant))).toEqual([changed])
      await run(store.insertPeerDefinition({ ...saved, id: "alpha", peer: { ...peer, id: "alpha" } }))
      expect((await run(store.listPeerDefinitions(tenant))).map((d) => d.id)).toEqual(["alpha", "forecast"])
      await run(store.deletePeerDefinition(tenant, "forecast"))
      expect((await run(store.listPeerDefinitions(tenant))).map((d) => d.id)).toEqual(["alpha"])
      expect(await run(store.listPeerDefinitions(other))).toHaveLength(1)
    })

    it("saves a console agent or job again only where it exists, in its own tenant", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf(), name = jobId(id())
      const agent = {
        tenant,
        id: "helper",
        spec: {
          id: "helper",
          name: "Helper",
          description: "",
          riskTier: "standard" as const,
          instructions: "Help.",
          tools: ["a.b"],
          output: {},
          limits: { maxSteps: 1, approvalTimeoutMs: 1 },
          model: { id: "m" }
        },
        createdBy: "carol",
        createdAt: "2026-12-13T10:00:00.000Z"
      }
      expect(await run(store.updateAgentDefinition(agent))).toBe(false) // nothing is made
      expect(await run(store.listAgentDefinitions(tenant))).toEqual([])
      await run(store.insertAgentDefinition(agent))
      const changed = {
        ...agent,
        spec: { ...agent.spec, instructions: "Help more." },
        updatedBy: "carol",
        updatedAt: "2026-12-14T10:00:00.000Z"
      }
      expect(await run(store.updateAgentDefinition(changed))).toBe(true)
      expect(await run(store.updateAgentDefinition({ ...changed, tenant: other }))).toBe(false)
      expect(await run(store.listAgentDefinitions(tenant))).toEqual([changed])

      const job = {
        tenant,
        id: name,
        job: { id: name, tenant, name: "J", agentId: "helper", input: { q: "x" }, manual: true },
        createdBy: "carol",
        createdAt: "2026-12-13T10:00:00.000Z"
      }
      expect(await run(store.updateJobDefinition(job))).toBe(false)
      await run(store.insertJobDefinition(job))
      const renamed = {
        ...job,
        job: { ...job.job, name: "K" },
        updatedBy: "carol",
        updatedAt: "2026-12-14T10:00:00.000Z"
      }
      expect(await run(store.updateJobDefinition({ ...renamed, tenant: other }))).toBe(false) // another tenant's id
      expect(await run(store.listJobDefinitions(tenant))).toEqual([job])
      expect(await run(store.updateJobDefinition(renamed))).toBe(true)
      expect(await run(store.listJobDefinitions(tenant))).toEqual([renamed])
    })

    it("keeps the tests of a job's releases, newest first, per tenant and job", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf(), job = jobId(id())
      const test = (over: Partial<ReleaseTest> = {}): ReleaseTest => ({
        tenant,
        jobId: job,
        release: "sha256:one",
        runId: runOf(),
        by: "mia",
        at: "2026-12-14T10:00:00.000Z",
        ...over
      })
      const first = test()
      const second = test({ release: "sha256:two", by: "carol", at: "2026-12-14T11:00:00.000Z" })
      await run(store.insertReleaseTest(first))
      await run(store.insertReleaseTest(second))
      await run(store.insertReleaseTest(test({ tenant: other })))
      await run(store.insertReleaseTest(test({ jobId: jobId(id()) })))
      expect(await run(store.listReleaseTests(tenant, job))).toEqual([second, first])
    })

    it("points an agent's test ids at versions, keeps one again under its id, and removes one", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const ref = (over: Partial<AgentTestRef> = {}): AgentTestRef => ({
        tenant,
        agentId: "stock-helper",
        id: "out-of-stock",
        version: "sha256:one",
        createdBy: "carol",
        createdAt: "2026-12-14T10:00:00.000Z",
        ...over
      })
      await run(store.saveAgentTest(ref()))
      await run(store.saveAgentTest(ref({ id: "a-first" })))
      await run(store.saveAgentTest(ref({ tenant: other })))
      await run(store.saveAgentTest(ref({ agentId: "other-agent" })))
      const again = ref({ version: "sha256:two", createdAt: "2026-12-14T11:00:00.000Z" })
      await run(store.saveAgentTest(again))
      expect(await run(store.listAgentTests(tenant, "stock-helper"))).toEqual([ref({ id: "a-first" }), again])
      expect(await run(store.deleteAgentTest(tenant, "stock-helper", "a-first"))).toBe(true)
      expect(await run(store.deleteAgentTest(tenant, "stock-helper", "a-first"))).toBe(false)
      expect(await run(store.listAgentTests(tenant, "stock-helper"))).toEqual([again])
      expect(await run(store.listAgentTests(other, "stock-helper"))).toEqual([ref({ tenant: other })])
    })

    it("keeps the runs of an agent's tests, newest first, per tenant and agent", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const ran = (over: Partial<TestRun> = {}): TestRun => ({
        tenant,
        agentId: "stock-helper",
        testId: "out-of-stock",
        testVersion: "sha256:one",
        agentVersion: "sha256:agent",
        runId: runOf(),
        by: "mia",
        at: "2026-12-14T10:00:00.000Z",
        ...over
      })
      const first = ran()
      const second = ran({ agentVersion: "sha256:newer", by: "carol", at: "2026-12-14T11:00:00.000Z" })
      await run(store.insertTestRun(first))
      await run(store.insertTestRun(second))
      await run(store.insertTestRun(ran({ tenant: other })))
      await run(store.insertTestRun(ran({ agentId: "other-agent" })))
      expect(await run(store.listTestRuns(tenant, "stock-helper"))).toEqual([second, first])
    })

    it("saves an API integration once per tenant and id", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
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
      const changed = { ...saved, title: "Parcels 2", updatedBy: "zed", updatedAt: "2026-12-14T10:00:00.000Z" }
      expect(await run(store.updateIntegration(changed))).toBe(true)
      expect(await run(store.updateIntegration({ ...changed, id: "unknown" }))).toBe(false)
      expect(await run(store.listIntegrations(tenant))).toEqual([changed])
      expect(await run(store.listIntegrations(other))).toEqual([{ ...saved, tenant: other }])
      await run(store.deleteIntegration(tenant, "parcels"))
      expect(await run(store.updateIntegration(changed))).toBe(false)
      expect(await run(store.listIntegrations(tenant))).toEqual([])
      expect(await run(store.listIntegrations(other))).toHaveLength(1)
    })

    it("stores job admissions per tenant, replaces on re-admit, and deletes", async () => {
      const { store } = await make()
      const t = tenantOf(), other = tenantOf()
      const admission = {
        tenant: t,
        jobId: jobId("j1"),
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
      await run(store.deleteAdmission(t, jobId("j1")))
      expect(await run(store.listAdmissions(t))).toEqual([])
      expect(await run(store.listAdmissions(other))).toHaveLength(1)
    })

    describe("what workers announce", () => {
      const clerk = (tenant: TenantId, version: string): Agent => ({
        id: "clerk",
        tenant,
        name: version,
        description: "d",
        riskTier: "standard",
        capabilities: [],
        tools: [],
        limits: { maxSteps: 1, approvalTimeoutMs: 1 }
      })
      const MINUTE = 60_000
      const nameOf = async (store: Store, t: TenantId) => (await run(store.listAgents(t))).map((a) => a.name)

      it("keeps the version a worker began to serve last, whoever repeats an older one", async () => {
        const { store } = await make()
        const t = tenantOf()
        expect(await run(store.announceAgent(clerk(t, "one"), { forMs: 10 * MINUTE }))).toBe("changed")
        expect(await run(store.announceAgent(clerk(t, "one"), { forMs: 10 * MINUTE }))).toBe("same")
        expect(await run(store.announceAgent(clerk(t, "two"), { forMs: 1000 }))).toBe("changed")
        expect(await run(store.announceAgent(clerk(t, "one"), { forMs: 10 * MINUTE }))).toBe("older")
        expect(await run(store.announceAgent(clerk(t, "two"), { forMs: 1000 }))).toBe("same")
        expect(await nameOf(store, t)).toEqual(["two"])
        // Another worker with the newer version started later still: an older one that began in between stays older.
        expect(await run(store.announceAgent(clerk(t, "three"), { forMs: 5 * MINUTE }))).toBe("older")
        // Another tenant's agent of the same name is another agent.
        const other = tenantOf()
        expect(await run(store.announceAgent(clerk(other, "one"), { forMs: 10 * MINUTE }))).toBe("changed")
        expect(await nameOf(store, t)).toEqual(["two"])
      })

      it("takes the last word from workers that do not say since when, and forgets an agent that is put on record", async () => {
        const { store } = await make()
        const t = tenantOf()
        expect(await run(store.announceAgent(clerk(t, "one"), {}))).toBe("changed")
        expect(await run(store.announceAgent(clerk(t, "two"), {}))).toBe("changed")
        expect(await run(store.announceAgent(clerk(t, "three"), { forMs: 0 }))).toBe("changed")
        expect(await run(store.announceAgent(clerk(t, "one"), {}))).toBe("older")
        await run(store.upsertAgent(clerk(t, "four")))
        expect(await run(store.announceAgent(clerk(t, "one"), { forMs: 10 * MINUTE }))).toBe("changed")
      })

      it("lets a worker correct since when it serves a version, where its first word was long on its way", async () => {
        const { store } = await make()
        const t = tenantOf()
        const says = (version: string, forMs: number, by: string) =>
          run(store.announceAgent(clerk(t, version), { forMs, by }))
        expect(await says("one", 0, "first")).toBe("changed") // in truth it began 10 s ago
        expect(await says("two", 5_000, "second")).toBe("older") // and this 5 s ago
        expect(await says("one", 10_000, "third")).toBe("same") // another worker's word corrects nothing
        expect(await says("two", 5_000, "second")).toBe("older")
        expect(await says("one", 10_000, "first")).toBe("same")
        expect(await says("two", 5_000, "second")).toBe("changed")
        expect(await nameOf(store, t)).toEqual(["two"])
      })

      it("goes back to an older version when nobody has announced the newest for a minute, by the database's clock", async () => {
        const { sql, store } = await make()
        if (!sql) return // the memory store's clock is the process's; the rule is registrations.test.ts's
        const t = tenantOf()
        const announce = (version: string, servedForMs: number) =>
          run(store.announceAgent(clerk(t, version), { forMs: servedForMs }))
        const pass = (seconds: number) =>
          sql(`UPDATE agents SET contested_at = contested_at - interval '${seconds} seconds' WHERE tenant = '${t}'`)
        await announce("one", 10 * MINUTE)
        await announce("two", 0)
        expect(await announce("one", 10 * MINUTE)).toBe("older")
        await pass(50)
        expect(await announce("one", 10 * MINUTE)).toBe("older")
        // A word of the newest and the minute begins again.
        expect(await announce("two", 0)).toBe("same")
        expect(await announce("one", 10 * MINUTE)).toBe("older")
        await pass(50)
        expect(await announce("one", 10 * MINUTE)).toBe("older")
        await pass(11)
        expect(await announce("one", 10 * MINUTE)).toBe("changed")
        expect(await nameOf(store, t)).toEqual(["one"])
      })

      it("tells one of many that it changed something, over two instances", async () => {
        const { another, store } = await make()
        const instances = [store, await another()]
        const t = tenantOf()
        for (const [version, servedForMs] of [["one", 10 * MINUTE], ["two", 0]] as const) {
          const answers = await Promise.all(
            Array.from(
              { length: 12 },
              (_, i) => run(instances[i % 2]!.announceAgent(clerk(t, version), { forMs: servedForMs }))
            )
          )
          expect(answers.filter((a) => a === "changed")).toHaveLength(1)
          expect(answers.filter((a) => a === "same")).toHaveLength(11)
        }
      })
    })

    it("replaces an agent on upsert and defaults separation of duties to ON", async () => {
      const { store } = await make()
      const t = tenantOf()
      const agent: Agent = {
        id: "refund-agent",
        tenant: t,
        name: "Refund",
        description: "d",
        riskTier: "standard" as const,
        capabilities: ["x"],
        tools: [],
        limits: { maxSteps: 6, approvalTimeoutMs: 1000 }
      }
      await run(store.upsertAgent(agent))
      await run(store.upsertAgent({ ...agent, name: "Refund v2" }))
      expect(await run(store.listAgents(t))).toEqual([{ ...agent, name: "Refund v2" }])
      expect(await run(store.getSettings(t))).toEqual({
        tenant: t,
        separationOfDuties: true,
        amountCapped: true,
        amountCap: 1000
      })
      const off = { tenant: t, separationOfDuties: false, amountCapped: false, amountCap: 1000 }
      await run(store.putSettings(off))
      expect(await run(store.getSettings(t))).toEqual(off)
      // The largest cap a tenant can set reads back exactly.
      await run(store.putSettings({ ...off, amountCapped: true, amountCap: Number.MAX_SAFE_INTEGER }))
      expect((await run(store.getSettings(t))).amountCap).toBe(Number.MAX_SAFE_INTEGER)
      await run(store.putSettings({ ...off, amountCapped: true, amountCap: 0 }))
      expect(await run(store.getSettings(t))).toMatchObject({ amountCapped: true, amountCap: 0 })
    })
  })

  describe("PackStore", () => {
    const at = "2026-12-23T10:00:00.000Z"
    /** A pack of one of each part, with ids of its own unless told otherwise. */
    const packOf = (tenant: TenantId, over: { packId?: string; agent?: string; job?: string } = {}): PackWrite => {
      const { agent = "reader", job = id(), packId = "desk" } = over
      const by = { tenant, createdBy: "carol", createdAt: at }
      const name = jobId(job)
      return {
        install: {
          tenant,
          packId,
          title: "Desk",
          version: "1.0.0",
          hash: "sha256:p",
          origin: "git",
          settings: { days: 5, model: { provider: "ollama", id: "m" } },
          parts: [
            { kind: "integration", id: "parcels", version: "sha256:i" },
            { kind: "skill", id: "tone", version: "sha256:s" },
            { kind: "agent", id: agent, version: "sha256:a" },
            { kind: "job", id: job, version: "sha256:j" }
          ],
          installedBy: "carol",
          installedAt: at
        },
        integrations: [{ ...by, id: "parcels", title: "Parcels", baseUrl: "https://api.parcels.example", tools: [] }],
        skills: [{ ...by, id: "tone", skill: { id: "tone", description: "How to write", text: "Plainly." } }],
        agents: [{
          ...by,
          id: agent,
          spec: {
            id: agent,
            name: "Reader",
            description: "",
            riskTier: "standard" as const,
            instructions: "Read.",
            tools: ["parcels.get"],
            output: {},
            limits: { maxSteps: 1, approvalTimeoutMs: 1 },
            model: { id: "m" }
          }
        }],
        jobs: [{
          ...by,
          id: name,
          job: { id: name, tenant, name: "J", agentId: agent, input: { days: 5 }, manual: true }
        }],
        audit: { ts: at, step: "pack", outcome: `${tenant} pack ${packId} installed by carol` }
      }
    }
    /** All a tenant has that an install writes. */
    const held = async (store: Store, tenant: TenantId) => ({
      installs: await run(store.listPackInstalls(tenant)),
      integrations: await run(store.listIntegrations(tenant)),
      skills: await run(store.listSkillDefinitions(tenant)),
      agents: await run(store.listAgentDefinitions(tenant)),
      jobs: await run(store.listJobDefinitions(tenant)),
      audit: (await run(store.listAudit("-" as Run["id"]))).filter((e) => e.outcome.startsWith(tenant))
        .map(({ runId: _, ...e }) => e)
    })
    const nothing = { installs: [], integrations: [], skills: [], agents: [], jobs: [], audit: [] }

    it("writes a pack's record, its parts and the audit entry as one, per tenant", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const pack = packOf(tenant)
      expect(await run(store.installPack(pack))).toBe(true)
      expect(await held(store, tenant)).toEqual({
        installs: [pack.install],
        integrations: pack.integrations,
        skills: pack.skills,
        agents: pack.agents,
        jobs: pack.jobs,
        audit: [pack.audit]
      })
      expect(await held(store, tenantOf())).toEqual(nothing)
      expect(await run(store.installPack(packOf(tenantOf())))).toBe(true) // the same ids, another tenant
    })

    it("writes nothing at all when the last part's id is taken, by whichever tenant", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const theirs = packOf(other)
      expect(await run(store.installPack(theirs))).toBe(true)
      expect(await run(store.installPack(packOf(tenant, { job: theirs.jobs[0]!.id })))).toBe(false)
      expect(await held(store, tenant)).toEqual(nothing)
      expect((await held(store, other)).jobs).toEqual(theirs.jobs)
    })

    it.each<[string, (store: Store, p: PackWrite) => Effect.Effect<unknown, unknown>]>([
      ["integration", (s, p) => s.insertIntegration({ ...p.integrations[0]!, title: "Mine" })],
      ["skill", (s, p) => s.insertSkillDefinition({ ...p.skills[0]!, createdBy: "zed" })],
      ["agent", (s, p) => s.insertAgentDefinition({ ...p.agents[0]!, createdBy: "zed" })],
      ["job", (s, p) => s.insertJobDefinition({ ...p.jobs[0]!, createdBy: "zed" })]
    ])("leaves the %s that was there first as it is", async (_kind, before) => {
      const { store } = await make()
      const pack = packOf(tenantOf())
      await run(before(store, pack))
      const was = await held(store, pack.install.tenant)
      expect(await run(store.installPack(pack))).toBe(false)
      expect(await held(store, pack.install.tenant)).toEqual(was)
    })

    it("has a pack once: of two at the same moment one is written", async () => {
      const { another, store } = await make()
      const tenant = tenantOf()
      const stores = [store, await another()]
      // Different ids in each, so that only the pack is the same.
      const done = await Promise.all(
        stores.map((s, i) =>
          run(s.installPack({ ...packOf(tenant, { agent: `a${i}` }), integrations: [], skills: [] }))
        )
      )
      expect(done.sort()).toEqual([false, true])
      expect(await held(store, tenant)).toMatchObject({ installs: [{ packId: "desk" }] })
      expect((await held(store, tenant)).agents).toHaveLength(1)
    })

    it("does not leave a new job under an admission given to an earlier one of its id", async () => {
      const { store } = await make()
      const tenant = tenantOf()
      const pack = packOf(tenant)
      const admission = {
        tenant,
        definitionHash: "sha256:a",
        agentSpecHash: "sha256:s",
        release: "sha256:r",
        grants: { view: [], edit: [], run: ["operator" as const] },
        waivedTools: [],
        approvedBy: "mia",
        approvedAt: at
      }
      await run(store.putAdmission({ ...admission, jobId: pack.jobs[0]!.id }))
      await run(store.putAdmission({ ...admission, jobId: jobId("another") }))
      expect(await run(store.installPack(pack))).toBe(true)
      expect((await run(store.listAdmissions(tenant))).map((a) => a.jobId)).toEqual(["another"])
    })

    it("detaches a pack: the record goes, its parts stay, and it is said once", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const pack = packOf(tenant)
      await run(store.installPack(pack))
      await run(store.installPack(packOf(other)))
      const detached = { ...pack.audit, outcome: `${tenant} pack desk detached by carol` }
      expect(await run(store.detachPack(tenant, "absent", detached))).toBe(false)
      expect(await run(store.detachPack(tenant, "desk", detached))).toBe(true)
      expect(await run(store.detachPack(tenant, "desk", detached))).toBe(false)
      expect(await held(store, tenant)).toEqual({
        installs: [],
        integrations: pack.integrations,
        skills: pack.skills,
        agents: pack.agents,
        jobs: pack.jobs,
        audit: [pack.audit, detached]
      })
      expect(await run(store.listPackInstalls(other))).toHaveLength(1)
    })

    /** `pack` with its agent and its API as other content, its skill gone and another job. */
    const upgradeOf = (pack: PackWrite): PackWrite => {
      const { tenant } = pack.install
      const [agent] = pack.agents, [api] = pack.integrations, [job] = pack.jobs
      const added = jobId(id())
      const [i, s, a, j] = pack.install.parts
      return {
        install: {
          ...pack.install,
          version: "2.0.0",
          hash: "sha256:p2",
          parts: [{ ...i!, version: "sha256:i2" }, { ...a!, version: "sha256:a2" }, j!, { ...j!, id: added }]
        },
        integrations: [],
        skills: [],
        agents: [],
        jobs: [{ ...job!, id: added, job: { ...job!.job, id: added } }],
        upgrade: {
          from: pack.install,
          changed: {
            integrations: [{ ...api!, baseUrl: "https://new.parcels.example" }],
            skills: [],
            agents: [{ ...agent!, spec: { ...agent!.spec, name: "Reader 2" }, updatedBy: "zoe", updatedAt: at }],
            jobs: []
          },
          removed: [s!]
        },
        audit: { ...pack.audit, outcome: `${tenant} pack desk upgraded by zoe` }
      }
    }
    const registered = (tenant: TenantId, agentId: string) => ({
      id: agentId,
      tenant,
      name: "R",
      description: "",
      riskTier: "standard" as const,
      capabilities: [],
      tools: [],
      limits: { maxSteps: 1, approvalTimeoutMs: 1 }
    })
    /** What belongs to the pack's agent and job alone: a test, what a worker registered, an admission. */
    const usedBy = async (store: Store, pack: PackWrite) => {
      const { tenant } = pack.install
      const agentId = pack.agents[0]!.id
      await run(store.upsertAgent(registered(tenant, agentId)))
      await run(
        store.saveAgentTest({ tenant, agentId, id: "t1", version: "sha256:t", createdBy: "carol", createdAt: at })
      )
      await run(store.putAdmission({
        tenant,
        jobId: pack.jobs[0]!.id,
        definitionHash: "sha256:a",
        release: "sha256:r",
        grants: { view: [], edit: [], run: ["operator"] },
        waivedTools: [],
        approvedBy: "mia",
        approvedAt: at
      }))
      await run(store.putBinding({
        tenant,
        level: "job",
        scopeId: pack.jobs[0]!.id,
        slot: "db.shop",
        secret: "shop-reader",
        allowOverride: false,
        setBy: "mia",
        setAt: at
      }))
    }
    const kept = async (store: Store, pack: PackWrite) => ({
      agents: (await run(store.listAgents(pack.install.tenant))).map((a) => a.id),
      tests: (await run(store.listAgentTests(pack.install.tenant, pack.agents[0]!.id))).map((t) => t.id),
      admissions: (await run(store.listAdmissions(pack.install.tenant))).map((a) => a.jobId),
      bound: (await run(store.listBindings(pack.install.tenant))).map((b) => b.scopeId)
    })

    it("upgrades a pack as one write: what changed, what is new and what goes, and nothing else", async () => {
      const { store } = await make()
      const pack = packOf(tenantOf()), other = packOf(tenantOf())
      const { tenant } = pack.install
      const second = upgradeOf(pack)
      expect(await run(store.installPack(second))).toBe(false) // it has none to upgrade
      expect(await held(store, tenant)).toEqual(nothing)
      await run(store.installPack(pack))
      await run(store.installPack(other))
      await usedBy(store, pack)
      expect(await run(store.installPack(second))).toBe(true)
      expect(await held(store, tenant)).toEqual({
        installs: [second.install],
        integrations: second.upgrade!.changed.integrations,
        skills: [],
        agents: second.upgrade!.changed.agents,
        jobs: [...pack.jobs, ...second.jobs].sort((a, b) => a.id < b.id ? -1 : 1),
        audit: [pack.audit, second.audit]
      })
      // Whether the job's admission still holds is for its release to say.
      expect(await kept(store, pack)).toEqual({
        agents: [pack.agents[0]!.id],
        tests: ["t1"],
        admissions: [pack.jobs[0]!.id],
        bound: [pack.jobs[0]!.id]
      })
      expect(await held(store, other.install.tenant)).toMatchObject({ skills: other.skills, agents: other.agents })
      // From a record that is no longer there.
      const now = await held(store, tenant)
      expect(await run(store.installPack(upgradeOf(pack)))).toBe(false)
      expect(await held(store, tenant)).toEqual(now)
    })

    it.each<[string, (p: PackWrite, s: Store) => Effect.Effect<unknown, unknown>]>([
      ["an id it adds is taken", (p, s) => s.insertJobDefinition(p.jobs[0]!)],
      ["a part it changes is gone", (p, s) => s.deleteAgentDefinition(p.install.tenant, p.install.parts[1]!.id)]
    ])("writes nothing of an upgrade when %s", async (_why, meanwhile) => {
      const { store } = await make()
      const pack = packOf(tenantOf())
      await run(store.installPack(pack))
      const second = upgradeOf(pack)
      await run(meanwhile(second, store))
      const was = await held(store, pack.install.tenant)
      expect(await run(store.installPack(second))).toBe(false)
      expect(await held(store, pack.install.tenant)).toEqual(was)
    })

    it("removes a pack with every part and what belonged to it, only as it was read", async () => {
      const { store } = await make()
      const pack = packOf(tenantOf()), other = packOf(tenantOf())
      const { tenant } = pack.install
      await run(store.installPack(pack))
      await run(store.installPack(other))
      for (const p of [pack, other]) await usedBy(store, p)
      await run(store.upsertAgent(registered(tenant, "mine")))
      const removed = { ...pack.audit, outcome: `${tenant} pack desk removed by carol` }
      const was = await held(store, tenant)
      expect(await run(store.removePack({ ...pack.install, settings: { days: 6 } }, removed))).toBe(false)
      expect(await held(store, tenant)).toEqual(was)
      expect(await run(store.removePack(pack.install, removed))).toBe(true)
      expect(await run(store.removePack(pack.install, removed))).toBe(false)
      expect(await held(store, tenant)).toEqual({ ...nothing, audit: [pack.audit, removed] })
      expect(await kept(store, pack)).toEqual({ agents: ["mine"], tests: [], admissions: [], bound: [] })
      expect(await held(store, other.install.tenant)).toMatchObject({ skills: other.skills, jobs: other.jobs })
      expect(await kept(store, other)).toMatchObject({
        tests: ["t1"],
        admissions: [other.jobs[0]!.id],
        bound: [other.jobs[0]!.id]
      })
      expect(await run(store.installPack(pack))).toBe(true) // and it can be installed again
    })

    it("points an uploaded pack's id at a version, per tenant, and at a newer one after", async () => {
      const { store } = await make()
      const tenant = tenantOf(), other = tenantOf()
      const one = {
        tenant,
        id: "desk",
        hash: "sha256:1",
        uploadedBy: "carol",
        uploadedAt: at,
        summary: { title: "Desk" }
      }
      const two = { ...one, hash: "sha256:2", uploadedAt: "2026-12-23T11:00:00.000Z" }
      const entry = (outcome: string) => ({ ts: at, step: "pack", outcome: `${tenant} ${outcome}` })
      await run(store.putPackUpload(one, entry("one")))
      await run(store.putPackUpload({ ...one, id: "audit" }, entry("audit")))
      await run(store.putPackUpload({ ...one, tenant: other }, entry("other")))
      await run(store.putPackUpload(two, entry("two")))
      expect(await run(store.listPackUploads(tenant))).toEqual([{ ...one, id: "audit" }, two])
      expect(await run(store.deletePackUpload(tenant, "desk", entry("gone")))).toBe(true)
      expect(await run(store.deletePackUpload(tenant, "desk", entry("gone again")))).toBe(false)
      expect(await run(store.listPackUploads(tenant))).toHaveLength(1)
      expect(await run(store.listPackUploads(other))).toHaveLength(1)
      // Each write with its entry, and none for a file that was not there.
      const written = (await run(store.listAudit("-" as Run["id"]))).filter((e) => e.outcome.startsWith(tenant))
      expect(written.map((e) => e.outcome)).toEqual(
        ["one", "audit", "other", "two", "gone"].map((what) => `${tenant} ${what}`)
      )
    })
  })

  describe("ConfigStore", () => {
    it("sets, replaces and removes a binding per scope and slot, per tenant", async () => {
      const { store } = await make()
      const t = tenantOf(), other = tenantOf()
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

    it("drops a grant only while no newer decision replaced it", async () => {
      const { store } = await make()
      const t = tenantOf()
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
      await run(store.deleteGrant(grant))
      expect(await mine()).toEqual([{ ...grant, revision: 2, desired: "removed" }])
      await run(store.deleteGrant({ ...grant, revision: 2 }))
      expect(await mine()).toEqual([])
    })

    it("keeps what each machine has of a tenant's tool servers, as it said it last", async () => {
      const { store } = await make()
      const [t, other] = [tenantOf(), tenantOf()]
      const kb = { revision: 1, phase: "ready" as const, steps: ["started"], url: "http://kb/mcp", healthy: true }
      const hosts = async (of = t) =>
        (await run(store.listToolHosts())).filter((h) => h.tenant === of).map(({ host, servers }) => ({
          host,
          servers
        }))
      expect(await run(store.putToolHost({ tenant: t, host: "b", servers: { kb } }))).toBe(true)
      expect(await run(store.putToolHost({ tenant: t, host: "a", servers: { kb } }))).toBe(true)
      expect(await run(store.putToolHost({ tenant: other, host: "a", servers: { kb } }))).toBe(true)
      expect(await hosts()).toEqual([{ host: "a", servers: { kb } }, { host: "b", servers: { kb } }])
      // Said again: heard, and nothing changed.
      expect(await run(store.putToolHost({ tenant: t, host: "a", servers: { kb } }))).toBe(false)
      const now = { kb: { ...kb, healthy: false }, wiki: { revision: 4, phase: "installing" as const, steps: [] } }
      expect(await run(store.putToolHost({ tenant: t, host: "a", servers: now }))).toBe(true)
      expect(await hosts()).toEqual([{ host: "a", servers: now }, { host: "b", servers: { kb } }])
      // One with none of them has no entry.
      expect(await run(store.putToolHost({ tenant: t, host: "a", servers: {} }))).toBe(true)
      expect(await run(store.putToolHost({ tenant: t, host: "a", servers: {} }))).toBe(false)
      expect(await hosts()).toEqual([{ host: "b", servers: { kb } }])
      expect(await hosts(other)).toHaveLength(1)
      const [heard] = (await run(store.listToolHosts())).filter((h) => h.tenant === t)
      expect(heard!.unheardMs).toBeGreaterThanOrEqual(0)
      expect(heard!.unheardMs).toBeLessThan(60_000)
    })

    it("forgets a tenant's machine that is gone, when another of them speaks", async () => {
      const { store, unheardFor } = await make()
      const [t, other] = [tenantOf(), tenantOf()]
      const kb = { revision: 1, phase: "ready" as const, steps: [] }
      for (const tenant of [t, other]) await run(store.putToolHost({ tenant, host: "lost", servers: { kb } }))
      await run(store.putToolHost({ tenant: t, host: "late", servers: { kb } }))
      await run(store.putToolHost({ tenant: t, host: "here", servers: { kb } }))
      await unheardFor("lost", GONE_MS + 1_000)
      await unheardFor("late", GONE_MS - 60_000)
      expect(await run(store.putToolHost({ tenant: t, host: "here", servers: { kb } }))).toBe(true)
      const left = (await run(store.listToolHosts())).filter((h) => h.tenant === t || h.tenant === other)
      expect(left.map((h) => [h.tenant === t, h.host]).sort()).toEqual([
        [false, "lost"],
        [true, "here"],
        [true, "late"]
      ])
    })
  })
})

const sampleAgent = {
  id: "stock-helper",
  name: "Stock helper",
  description: "Says what is out of stock",
  riskTier: "standard" as const,
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}
const sampleJob = {
  id: "stock-daily",
  tenant: "acme",
  name: "Daily stock",
  agentId: "stock-helper",
  input: { q: "?" },
  manual: true
}
const sampleIntegration = {
  id: "stock",
  baseUrl: "https://stock.example",
  subscription: { header: "x-key", secret: "STOCK_KEY" },
  tools: [{
    name: "stock.listItems",
    operationId: "listItems",
    path: "/items",
    description: "List items",
    classification: "internal" as const,
    capability: "stock.read",
    parameters: [{ name: "q", in: "query" as const, type: "string" as const, required: false }]
  }]
}

describe.each(adapters)("Definition versions: %s", (_, make) => {
  describe("VersionStore", () => {
    it("writes a version once, lists a name newest first without content, and keeps tenants apart", async () => {
      const { store } = await make()
      const tenant = tenantId(randomUUID())
      const meta = (v: DefinitionVersion) => ({
        tenant: v.tenant,
        kind: v.kind,
        hash: v.hash,
        name: v.name,
        createdBy: v.createdBy,
        createdAt: v.createdAt
      })
      const make1 = (v: Version, createdAt: string): DefinitionVersion => ({
        ...v,
        tenant,
        createdBy: "carol",
        createdAt
      })
      const one = make1(
        releaseVersion("helper", { job: "helper", agent: "sha256:a", integrations: { api: "sha256:b" } }),
        "2026-12-12T10:00:00.000Z"
      )
      const two = make1(releaseVersion("helper", { job: "helper" }), "2026-12-12T11:00:00.000Z")
      expect(await run(store.insertVersion(one))).toBe(true)
      expect(await run(store.insertVersion({ ...one, createdBy: "zed" }))).toBe(false)
      expect(await run(store.insertVersion(two))).toBe(true)
      expect(await run(store.getVersion(tenant, "release", one.hash))).toEqual(one)
      expect(await run(store.getVersion(tenant, "job", one.hash))).toBeUndefined()
      expect(await run(store.getVersion(tenantId(randomUUID()), "release", one.hash))).toBeUndefined()
      expect(await run(store.listVersions(tenant, "release", "helper"))).toEqual([meta(two), meta(one)])
      expect(await run(store.listVersions(tenantId(randomUUID()), "release", "helper"))).toEqual([])
    })

    it("keeps an agent, a job and an integration as written, and reads each back through its hash", async () => {
      const { store } = await make()
      const tenant = tenantId(randomUUID())
      const spec = await run(decodeSpec(sampleAgent))
      const job = await run(decodeJob(sampleJob))
      const versions: Version[] = [agentVersion(spec), jobVersion(job), integrationVersion({ ...sampleIntegration })]
      for (const v of versions) {
        const stored: DefinitionVersion = { ...v, tenant, createdBy: "carol", createdAt: "2026-12-12T10:00:00.000Z" }
        expect(await run(store.insertVersion(stored))).toBe(true)
        expect(await run(store.getVersion(tenant, v.kind, v.hash))).toEqual(stored)
        expect((await run(store.listVersions(tenant, v.kind, v.name))).map((m) => m.hash)).toEqual([v.hash])
        expect(await run(typedVersion((await run(store.getVersion(tenant, v.kind, v.hash)))!))).toEqual(stored)
      }
    })

    it("reads an old version a newer schema would refuse, and refuses one whose content no longer matches its hash", async () => {
      const { store } = await make()
      const tenant = tenantId(randomUUID())
      // Written before a field became required: its hash is of what was written.
      const old = { id: "stock-helper", name: "Old", legacy: true }
      const written = { kind: "agent" as const, hash: canonicalHash(old), name: "stock-helper", content: old }
      await run(
        store.insertVersion(
          {
            ...written,
            tenant,
            createdBy: "carol",
            createdAt: "2026-12-12T10:00:00.000Z"
          } as unknown as DefinitionVersion
        )
      )
      const read = await run(store.getVersion(tenant, "agent", written.hash))
      expect(read?.content).toEqual(old)
      expect(await run(store.listVersions(tenant, "agent", "stock-helper"))).toHaveLength(1)
      // ... but is not a typed value today
      await expect(run(typedVersion(read!))).rejects.toBeDefined()
      // content that is not what the hash says is never handed out
      await run(
        store.insertVersion(
          {
            ...written,
            hash: "sha256:wrong",
            tenant,
            createdBy: "carol",
            createdAt: "2026-12-12T10:00:00.000Z"
          } as unknown as DefinitionVersion
        )
      )
      await expect(run(store.getVersion(tenant, "agent", "sha256:wrong"))).rejects.toBeDefined()
      expect(await run(store.listVersions(tenant, "agent", "stock-helper"))).toHaveLength(2)
    })
  })
})

describe.each(adapters.filter(([n]) => n.startsWith("postgres")))("Version immutability: %s", (_, make) => {
  it("rejects UPDATE, DELETE and TRUNCATE at the database", async () => {
    const { store, sql } = await make()
    await run(store.insertVersion({
      tenant: tenantId(randomUUID()),
      kind: "release",
      hash: "sha256:one",
      name: "helper",
      content: { job: "helper" },
      createdBy: "carol",
      createdAt: "2026-12-12T10:00:00.000Z"
    }))
    await expect(sql!("UPDATE definition_versions SET name = 'x'")).rejects.toThrow(/immutable/)
    await expect(sql!("DELETE FROM definition_versions")).rejects.toThrow(/immutable/)
    await expect(sql!("TRUNCATE definition_versions")).rejects.toThrow(/immutable/)
  })
})

describe.each(adapters.filter(([n]) => n.startsWith("postgres")))("Test run immutability: %s", (_, make) => {
  it("rejects UPDATE, DELETE and TRUNCATE at the database", async () => {
    const { store, sql } = await make()
    await run(store.insertTestRun({
      tenant: tenantId(randomUUID()),
      agentId: "stock-helper",
      testId: "out-of-stock",
      testVersion: "sha256:one",
      agentVersion: "sha256:agent",
      runId: toRunId(randomUUID()),
      by: "mia",
      at: "2026-12-14T10:00:00.000Z"
    }))
    await expect(sql!("UPDATE test_runs SET tested_by = 'x'")).rejects.toThrow(/append-only/)
    await expect(sql!("DELETE FROM test_runs")).rejects.toThrow(/append-only/)
    await expect(sql!("TRUNCATE test_runs")).rejects.toThrow(/append-only/)
  })
})

describe.each(adapters.filter(([n]) => n.startsWith("postgres")))("Release test immutability: %s", (_, make) => {
  it("rejects UPDATE, DELETE and TRUNCATE at the database", async () => {
    const { store, sql } = await make()
    await run(store.insertReleaseTest({
      tenant: tenantId(randomUUID()),
      jobId: jobId(randomUUID()),
      release: "sha256:one",
      runId: toRunId(randomUUID()),
      by: "mia",
      at: "2026-12-14T10:00:00.000Z"
    }))
    await expect(sql!("UPDATE release_tests SET tested_by = 'x'")).rejects.toThrow(/append-only/)
    await expect(sql!("DELETE FROM release_tests")).rejects.toThrow(/append-only/)
    await expect(sql!("TRUNCATE release_tests")).rejects.toThrow(/append-only/)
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
