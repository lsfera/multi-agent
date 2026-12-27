// Who may read a run and speak in it, and what reading it gives back: the API's routes over a real Postgres. The engine
// is only recorded here; the conversation end to end, on a real Temporal server, is in apps/worker.
import type { ListedRun, RunId, TenantId } from "@agent-platform/contracts"
import { type Postgres, startPostgres } from "@agent-platform/testing"
import { Effect } from "effect"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { demoUsers, DevAuthenticator } from "../src/domain/auth"
import type { RunDetail, RunEvent } from "../src/domain/types"
import { createApp } from "../src/edge/app"
import { poolQueryable } from "../src/store/migrations"
import { PostgresStore } from "../src/store/postgres"
import { freshTemporal } from "./support/temporal"

const auth = new DevAuthenticator("test", demoUsers)
let controller: Awaited<ReturnType<typeof freshTemporal>>["controller"]
let probe: Awaited<ReturnType<typeof freshTemporal>>["probe"]
let postgres: Postgres
let pool: pg.Pool
let app: ReturnType<typeof createApp>

const call = async (who: string, method: string, path: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${auth.issue(who, Date.now())}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  return { status: response.status, body: await response.json() as any }
}
const ingest = async (path: string, body: unknown) => {
  const response = await app.request(`/internal${path}`, {
    method: "POST",
    headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
    body: JSON.stringify(body)
  })
  return response.status
}

/** A run that `requester` started and that is now in this state. */
const run = async (id: string, requester: string, status = "waiting_input") => {
  // The run's workflow is open in Temporal, as a run that is going has one.
  await Effect.runPromise(
    controller.start(id as RunId, { agentId: "clerk", tenant: "acme" as TenantId, requester, input: {} })
  )
  return ingest("/runs", {
    id,
    tenant: "acme",
    agentId: "clerk",
    requester,
    status,
    startedAt: "2027-01-01T00:00:00.000Z",
    summary: {}
  })
}
let n = 0
const said = (runId: string, from: "user" | "agent", step: number, text: string): RunEvent => ({
  id: `${runId}:${++n}`,
  runId,
  ts: "2027-01-01T00:00:01.000Z",
  attempt: 1,
  kind: "message",
  step,
  from,
  text
})

beforeAll(async () => {
  ;({ controller, probe } = await freshTemporal())
  postgres = await startPostgres()
  pool = new pg.Pool({ connectionString: await postgres.database(), max: 3 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  app = createApp({ store, auth, devAuth: auth, controller, ingestToken: "ingest" })
}, 120_000)
afterAll(async () => {
  await app?.dispose()
  await pool?.end()
  await postgres?.stop()
})

describe("the list of runs", () => {
  const started = (runId: string, input: Record<string, unknown>) =>
    ingest("/events", {
      id: `${runId}:input`,
      runId,
      ts: "2027-01-01T00:00:00.000Z",
      attempt: 1,
      kind: "input",
      agentId: "clerk",
      requester: "dave",
      input
    })
  const listed = async (who: string) => (await call(who, "GET", "/api/runs")).body as Array<ListedRun>
  const about = async (id: string) => (await listed("bob")).find((r) => r.id === id)?.about

  it("says what each was started with, in a few short values, to whoever may read the run", async () => {
    for (const id of ["r-chat", "r-order", "r-event", "r-long", "r-none", "r-empty"]) await run(id, "dave")
    await started("r-chat", { message: "  Two nights in\n Rome\u0000?  " })
    await ingest("/events", said("r-chat", "agent", 0, "When?")) // what came after is not what it is about
    await started("r-order", { orderId: "o-1", amount: 12.5, urgent: false, note: "a fourth", lines: [1] })
    await started("r-event", { data: { invoice: "I-7", lines: { n: 1 } }, tags: ["a"] })
    await started("r-long", { text: "x".repeat(4000) })
    await started("r-empty", {})
    expect(await about("r-chat")).toEqual({ message: "Two nights in Rome ?" })
    expect(await about("r-order")).toEqual({ orderId: "o-1", amount: 12.5, urgent: false })
    expect(await about("r-event")).toEqual({ invoice: "I-7" })
    expect(await about("r-long")).toEqual({ text: `${"x".repeat(200)}…` })
    expect(await about("r-none")).toBeUndefined()
    expect(await about("r-empty")).toBeUndefined()
    // Mia's role reads no runs, so she is told of none of them; another tenant neither.
    expect((await listed("mia")).filter((r) => r.about !== undefined)).toEqual([])
    expect(await listed("zed")).toEqual([])
  })
})

describe("a run's record", () => {
  it("is read back whole and in order, and a report sent twice is kept once", async () => {
    await run("r-read", "bob")
    // A tool's answer can hold a NUL, which a database may not take as it is.
    const events = [said("r-read", "agent", 0, "Which\u0000?"), said("r-read", "user", 0, "That one")]
    for (const e of [...events, events[0]!]) expect(await ingest("/events", e)).toBe(200)
    const read = (await call("bob", "GET", "/api/runs/r-read")).body as RunDetail
    expect(read.events).toEqual(events)
    expect(read.trace.id).toMatch(/^[0-9a-f]{32}$/)
  })

  it("refuses what is not an entry of a record", async () => {
    expect(await ingest("/events", { id: "x", runId: "r-read", ts: "t", attempt: 1, kind: "gossip" })).toBe(400)
  })

  it("is seen by those who may see the run, and by whoever started it", async () => {
    // Mia's role reads no runs; this one she started herself.
    await run("r-mia", "mia")
    await run("r-other", "bob")
    for (const who of ["mia", "alice", "bob", "carol"]) {
      expect((await call(who, "GET", "/api/runs/r-mia")).status, who).toBe(200)
    }
    expect((await call("mia", "GET", "/api/runs/r-other")).status).toBe(403)
    expect((await call("zed", "GET", "/api/runs/r-mia")).status).toBe(404)
    expect((await call("mia", "GET", "/api/runs")).body.map((r: { id: string }) => r.id)).toEqual(["r-mia"])
  })
})

describe("speaking in a run", () => {
  const answer = (who: string, runId: string, question: number) =>
    call(who, "POST", `/api/runs/${runId}/messages`, { text: "yes", question })

  it("is for whoever started it, and only to the question now waiting", async () => {
    await run("r-talk", "mia")
    await ingest("/events", said("r-talk", "agent", 2, "Sure?"))
    for (const who of ["alice", "bob", "carol", "dave"]) {
      expect((await answer(who, "r-talk", 2)).status, who).toBe(403)
      expect((await call(who, "POST", "/api/runs/r-talk/end")).status, who).toBe(403)
    }
    expect((await answer("mia", "r-talk", 1)).status).toBe(409)
    expect((await answer("mia", "r-talk", 2)).status).toBe(200)
    expect(await probe.signals("r-talk" as RunId, "message")).toEqual([{ step: 2, text: "yes", by: "mia" }])
    expect((await call("mia", "POST", "/api/runs/r-talk/end")).status).toBe(200)
    expect(await probe.signals("r-talk" as RunId, "kill")).toHaveLength(1)
  })

  it("is told that the run has ended, when its workflow has and its last report has not arrived", async () => {
    await run("r-lost", "mia")
    await ingest("/events", said("r-lost", "agent", 1, "Still there?"))
    await probe.close("r-lost" as RunId)
    for (const res of [await answer("mia", "r-lost", 1), await call("mia", "POST", "/api/runs/r-lost/end")]) {
      expect([res.status, res.body.error]).toEqual([409, "this run has ended"])
    }
  })

  it("is over for a question once it is answered, before the run says it has moved on", async () => {
    await run("r-answered", "dave")
    for (const e of [said("r-answered", "agent", 0, "Sure?"), said("r-answered", "user", 0, "yes")]) {
      await ingest("/events", e)
    }
    expect((await answer("dave", "r-answered", 0)).status).toBe(409)
    expect((await call("dave", "GET", "/api/runs/r-answered")).body.reply).toEqual({})
  })

  it("takes nothing while the run is not asking", async () => {
    await run("r-busy", "dave", "running")
    await ingest("/events", said("r-busy", "agent", 0, "One moment"))
    expect((await answer("dave", "r-busy", 0)).status).toBe(409)
    expect((await call("dave", "POST", "/api/runs/r-busy/messages", { text: "", question: 0 })).status).toBe(400)
  })
})
