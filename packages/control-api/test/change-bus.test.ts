import { startPostgres } from "@agent-platform/testing"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, RecordingController, seedDemo } from "../src"
import { tenantId } from "../src/domain/ids"
import { ALL_TOPICS, type Topic } from "../src/edge/events"
import { PgChangeBus } from "../src/edge/pg-bus"

// Two API instances on one real database: what one says, a stream open on the other hears.
const postgres = await startPostgres()
const pools: pg.Pool[] = []
const buses: PgChangeBus[] = []
afterAll(async () => {
  await Promise.all(buses.map((b) => b.close()))
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await pause(10)
  expect(ok()).toBe(true)
}

async function instances(url: string, retryMs = 50) {
  const pool = new pg.Pool({ connectionString: url, max: 4 })
  pool.on("error", () => {})
  pools.push(pool)
  const make = async () => {
    const bus = new PgChangeBus({ listenUrl: url, query: (t, p) => pool.query(t, p), retryMs })
    await bus.start()
    buses.push(bus)
    return bus
  }
  return { a: await make(), b: await make(), pool }
}

const acme = tenantId("acme")
const globex = tenantId("globex")

describe("a connection that cannot be trusted", () => {
  it("says so at start when what it says does not come back to it", async () => {
    const said = await startPostgres()
    try {
      // It sends on one database and listens on another, as a pooler in the way would.
      const pool = new pg.Pool({ connectionString: await postgres.database(), max: 2 })
      pools.push(pool)
      const problems: string[] = []
      const bus = new PgChangeBus({
        listenUrl: await said.database(),
        query: (t, p) => pool.query(t, p),
        probeMs: 300,
        onProblem: (what) => problems.push(what)
      })
      await bus.start()
      buses.push(bus)
      expect(problems.join(" ")).toContain("DATABASE_URL_LISTEN")
    } finally {
      await said.stop()
    }
  })

  it("is quiet at start when it hears itself", async () => {
    const url = await postgres.database()
    const pool = new pg.Pool({ connectionString: url, max: 2 })
    pools.push(pool)
    const problems: string[] = []
    const bus = new PgChangeBus({
      listenUrl: url,
      query: (t, p) => pool.query(t, p),
      onProblem: (w) => problems.push(w)
    })
    await bus.start()
    buses.push(bus)
    expect(problems).toEqual([])
  })

  it("leaves no connection behind when it is closed", async () => {
    const url = await postgres.database()
    const { b, pool } = await instances(url)
    await b.close()
    await pause(200)
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = $1", [
      `changes-${b.instance}`
    ])
    expect(rows[0].n).toBe(0)
  })
})

describe("live updates across API instances", () => {
  it("tells the other instance's subscribers, once, and its own at once", async () => {
    const { a, b } = await instances(await postgres.database())
    const onA: Topic[] = []
    const onB: Topic[] = []
    a.subscribe(acme, (t) => onA.push(t))
    b.subscribe(acme, (t) => onB.push(t))
    a.publish(acme, "approvals")
    expect(onA).toEqual(["approvals"]) // its own, without waiting for the database
    await until(() => onB.length === 1)
    await pause(150)
    expect(onB).toEqual(["approvals"])
    expect(onA).toEqual(["approvals"]) // not heard again from the database
  })

  it("keeps tenants apart", async () => {
    const { a, b } = await instances(await postgres.database())
    const heard: string[] = []
    b.subscribe(globex, (t) => heard.push(`globex:${t}`))
    b.subscribe(acme, (t) => heard.push(`acme:${t}`))
    a.publish(acme, "runs")
    await until(() => heard.length === 1)
    await pause(100)
    expect(heard).toEqual(["acme:runs"])
  })

  it("ignores a notification that is not one of ours", async () => {
    const { b, pool } = await instances(await postgres.database())
    const heard: Topic[] = []
    b.subscribe(acme, (t) => heard.push(t))
    await pool.query("SELECT pg_notify('changes', 'not json')")
    await pool.query("SELECT pg_notify('changes', $1)", [JSON.stringify({ i: "x", t: "acme", k: "nonsense" })])
    await pool.query("SELECT pg_notify('changes', $1)", [JSON.stringify({ i: "x", t: "acme", k: "jobs" })])
    await until(() => heard.length === 1)
    expect(heard).toEqual(["jobs"])
  })

  it("says everything changed after the listening connection was lost, and listens again", async () => {
    const url = await postgres.database()
    const { a, b, pool } = await instances(url)
    const heard: Topic[] = []
    b.subscribe(acme, (t) => heard.push(t))
    await pool.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1", [
      `changes-${b.instance}`
    ])
    await until(() => ALL_TOPICS.every((t) => heard.includes(t)))
    heard.length = 0
    a.publish(acme, "settings")
    await until(() => heard.length === 1)
    expect(heard).toEqual(["settings"])
  })

  it("carries a write through one app to a stream open on the other", async () => {
    const url = await postgres.database()
    const { a, b } = await instances(url)
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const make = (changes: PgChangeBus) => {
      const store = new MemoryStore()
      seedDemo(store, Date.now())
      return createApp({
        store,
        auth: devAuth,
        devAuth,
        controller: new RecordingController(),
        ingestToken: "ingest",
        changes
      })
    }
    const writer = make(a)
    const reader = make(b)
    const as = (id: string) => ({
      authorization: `Bearer ${devAuth.issue(id, Date.now())}`,
      "content-type": "application/json"
    })
    const stream = await reader.request("/api/events", { headers: as("alice") })
    const decoder = new TextDecoder()
    const body = stream.body!.getReader()
    let text = ""
    const reading = (async () => {
      for (;;) {
        const { done, value } = await body.read()
        if (done) return
        text += decoder.decode(value)
      }
    })()
    await until(() => text.includes("event: ready"))
    const decided = await writer.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true })
    })
    expect(decided.status).toBe(200)
    await until(() => text.includes("event: changed\ndata: approvals"))
    expect(text).not.toContain("order-123")
    void body.cancel()
    void reading
  })
})
