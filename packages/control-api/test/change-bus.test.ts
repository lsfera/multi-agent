import { startPostgres } from "@agent-platform/testing"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { tenantId } from "../src/domain/ids"
import { ALL_TOPICS, type Topic } from "../src/edge/events"
import { PgChangeBus } from "../src/edge/pg-bus"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
await openSampleRuns(temporal.controller) // the sample runs are going, as in a deployment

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

  it("nudges the other instance's dispatcher, not its own, and a burst is one message", async () => {
    const url = await postgres.database()
    const pool = new pg.Pool({ connectionString: url, max: 4 })
    pool.on("error", () => {})
    pools.push(pool)
    const make = async () => {
      const bus = new PgChangeBus({ listenUrl: url, query: (t, p) => pool.query(t, p), nudgeMs: 40 })
      await bus.start()
      buses.push(bus)
      return bus
    }
    const a = await make()
    const b = await make()
    let onA = 0
    let onB = 0
    a.onNudge(() => onA++)
    b.onNudge(() => onB++)
    for (let i = 0; i < 20; i++) a.nudge()
    await until(() => onB >= 1)
    await pause(200)
    expect(onB).toBe(1) // twenty nudges, one message
    expect(onA).toBe(0) // not told of its own
    a.nudge() // and the next burst is heard again
    await until(() => onB === 2)
  })

  it("does not take a nudge for a change, or a change for a nudge", async () => {
    const { a, b, pool } = await instances(await postgres.database())
    const heard: Topic[] = []
    let nudges = 0
    b.subscribe(acme, (t) => heard.push(t))
    b.onNudge(() => nudges++)
    await pool.query("SELECT pg_notify('changes', $1)", [JSON.stringify({ i: "x", w: true })])
    await pool.query("SELECT pg_notify('changes', $1)", [JSON.stringify({ i: "x", t: "acme", k: "runs" })])
    await until(() => nudges === 1 && heard.length === 1)
    expect(heard).toEqual(["runs"])
    void a
  })

  it("says it, and does not throw, when a nudge cannot be sent", async () => {
    const problems: string[] = []
    const bus = new PgChangeBus({
      listenUrl: await postgres.database(),
      query: () => Promise.reject(new Error("connection gone")),
      nudgeMs: 5,
      onProblem: (what) => problems.push(what)
    })
    bus.nudge()
    bus.nudge()
    await until(() => problems.length === 1)
    expect(problems[0]).toContain("nudge could not be sent")
    buses.push(bus)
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
    const make = async (changes: PgChangeBus) => {
      const { store } = await freshStore({ sample: true })
      return createApp({
        store,
        auth: devAuth,
        devAuth,
        controller: temporal.controller,
        ingestToken: "ingest",
        changes
      })
    }
    const writer = await make(a)
    const reader = await make(b)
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
