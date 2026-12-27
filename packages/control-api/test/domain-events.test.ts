import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, type Run } from "../src"
import { type DomainEvent, eventsOfReport, MAX_DELIVERY_ATTEMPTS } from "../src/domain/events"
import { approvalId, runId, tenantId } from "../src/domain/ids"
import type { EventHandler } from "../src/service"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
await openSampleRuns(temporal.controller) // the sample runs are going, as in a deployment

const run = (over: Partial<Run> = {}): Run => ({
  id: runId("run-1"),
  tenant: tenantId("acme"),
  agentId: "refund-agent",
  status: "running",
  startedAt: "2026-12-12T10:00:00.000Z",
  requester: "dave",
  summary: { orderId: "o-1" },
  ...over
})

describe("eventsOfReport", () => {
  it("says a run began the first time it is known, and ended when it was going and is not", () => {
    expect(eventsOfReport(undefined, run()).map((e) => e._tag)).toEqual(["RunStarted"])
    expect(eventsOfReport({ status: "running" }, run({ status: "succeeded" })).map((e) => e._tag)).toEqual(["RunEnded"])
    expect(eventsOfReport(undefined, run({ status: "failed" })).map((e) => e._tag)).toEqual(["RunStarted", "RunEnded"])
  })
  it("says nothing of a report that changes neither", () => {
    expect(eventsOfReport({ status: "running" }, run({ summary: { orderId: "o-2" } }))).toEqual([])
    expect(eventsOfReport({ status: "failed" }, run({ status: "failed" }))).toEqual([])
  })
  it("keeps ids and statuses only, never what a run held", () => {
    const [started] = eventsOfReport(undefined, run())
    expect(JSON.stringify(started)).not.toContain("o-1")
    expect(started?.id).toBe("run-started:run-1")
  })
})

async function setup(handlers: ReadonlyArray<EventHandler>) {
  const { store, pool } = await freshStore({ sample: true })
  // The sample data's own events were delivered long ago: what a test sees is what it did.
  await pool.query("UPDATE outbox SET delivered_at = now()")
  // The wait after a failure passes at once: the last attempt is a day old.
  const later = (ago = "1 day") =>
    pool.query("UPDATE outbox SET last_attempt_at = now() - $1::interval WHERE delivered_at IS NULL", [ago])
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: temporal.controller,
    ingestToken: "ingest",
    eventHandlers: handlers
  })
  const as = (userId: string) => ({
    authorization: `Bearer ${devAuth.issue(userId, Date.now())}`,
    "content-type": "application/json"
  })
  const decide = () =>
    app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true })
    })
  return { app, store, decide, later }
}

describe("delivering events", () => {
  it("hands a decision's event to each handler once, and then it is done", async () => {
    const seen: DomainEvent[] = []
    const { app, decide } = await setup([{ name: "rec", handle: (e) => Effect.sync(() => void seen.push(e)) }])
    expect((await decide()).status).toBe(200)
    await app.deliverEvents()
    await app.deliverEvents()
    expect(seen).toMatchObject([{
      _tag: "ApprovalDecided",
      id: `approval-decided:${approvalId("appr-1")}`,
      tenant: "acme",
      decision: "approved",
      decidedBy: "alice"
    }])
  })

  it("tries again what a handler failed on, and at the limit only every ten minutes", async () => {
    let calls = 0
    const { app, decide, later } = await setup([{ name: "flaky", handle: () => (calls++, Effect.fail("down")) }])
    await decide()
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) {
      await later()
      await app.deliverEvents()
    }
    expect(calls).toBe(MAX_DELIVERY_ATTEMPTS)
    await later("9 minutes")
    await app.deliverEvents()
    expect(calls).toBe(MAX_DELIVERY_ATTEMPTS)
    await later("10 minutes")
    await app.deliverEvents()
    expect(calls).toBe(MAX_DELIVERY_ATTEMPTS + 1)
  })

  it("delivers new events before the parked ones, and tries one of those at a time while they fail", async () => {
    let down = true
    const tried: string[] = []
    const { app, store, later } = await setup([{
      name: "n",
      handle: (e) => Effect.suspend(() => (tried.push(e.runId), down ? Effect.fail("down") : Effect.void))
    }])
    const begin = (id: string) => Effect.runPromise(store.insertRunIfAbsent(run({ id: runId(id) })))
    await begin("old-1")
    await begin("old-2")
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) {
      await app.deliverEvents()
      await later()
    }
    expect(await Effect.runPromise(store.countParkedEvents())).toBe(2)
    await begin("new")
    tried.length = 0
    await app.deliverEvents()
    expect(tried).toEqual(["new", "old-1"])
    down = false
    tried.length = 0
    await later()
    await app.deliverEvents()
    expect(tried).toEqual(["new", "old-1", "old-2"])
    expect(await Effect.runPromise(store.countParkedEvents())).toBe(0)
  })

  it("delivers what it had parked once the handler is back, and then the run's later events, in order", async () => {
    const order: string[] = []
    let down = true
    const { app, store, later } = await setup([{
      name: "n",
      handle: (e) => down ? Effect.fail("down") : Effect.sync(() => void order.push(e._tag))
    }])
    const mine = { id: runId("parked-and-back") }
    await Effect.runPromise(store.insertRunIfAbsent(run(mine)))
    await Effect.runPromise(store.upsertRun(run({ ...mine, status: "succeeded", outcome: "done" })))
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS; i++) {
      await app.deliverEvents()
      await later()
    }
    expect(await Effect.runPromise(store.countParkedEvents())).toBe(1)
    down = false
    await app.deliverEvents()
    await app.deliverEvents()
    expect(order).toEqual(["RunStarted", "RunEnded"])
    expect(await Effect.runPromise(store.countParkedEvents())).toBe(0)
  })

  it("does not call a handler that is down again at once, however often it is nudged", async () => {
    let calls = 0
    const { app, decide } = await setup([{ name: "flaky", handle: () => (calls++, Effect.fail("down")) }])
    await decide()
    for (let i = 0; i < 20; i++) await app.deliverEvents()
    expect(calls).toBe(1)
  })

  it("sends a retry only to the handler that has not taken the event", async () => {
    let down = true
    const seen: string[] = []
    const { app, decide, later } = await setup([
      { name: "ok", handle: (e) => Effect.sync(() => void seen.push(e.id)) },
      { name: "later", handle: () => (down ? Effect.fail("down") : Effect.void) }
    ])
    await decide()
    await app.deliverEvents()
    await later()
    await app.deliverEvents()
    down = false
    await later()
    await app.deliverEvents()
    await later()
    await app.deliverEvents()
    expect(seen).toEqual([`approval-decided:${approvalId("appr-1")}`])
  })

  it("keeps the events of one run in order when the first fails", async () => {
    const order: string[] = []
    let down = true
    const { app, store, later } = await setup([{
      name: "n",
      handle: (e) => e._tag === "RunStarted" && down ? Effect.fail("down") : Effect.sync(() => void order.push(e._tag))
    }])
    const mine = { id: runId("not-in-the-sample-data") }
    await Effect.runPromise(store.insertRunIfAbsent(run(mine)))
    await Effect.runPromise(store.upsertRun(run({ ...mine, status: "succeeded", outcome: "done" })))
    await app.deliverEvents() // RunStarted fails, so RunEnded of the same run waits
    expect(order).toEqual([])
    down = false
    await later()
    await app.deliverEvents()
    expect(order).toEqual(["RunStarted", "RunEnded"])
  })

  it("does not make an event of a decision that lost", async () => {
    const seen: DomainEvent[] = []
    const { app, decide } = await setup([{ name: "rec", handle: (e) => Effect.sync(() => void seen.push(e)) }])
    await decide()
    expect((await decide()).status).not.toBe(200)
    await app.deliverEvents()
    expect(seen).toHaveLength(1)
  })
})
