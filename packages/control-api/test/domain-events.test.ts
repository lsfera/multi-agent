import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, type Run, seedDemo } from "../src"
import { type DomainEvent, eventsOfReport, MAX_DELIVERY_ATTEMPTS } from "../src/domain/events"
import { approvalId, runId, tenantId } from "../src/domain/ids"
import type { EventHandler } from "../src/service"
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

function setup(handlers: ReadonlyArray<EventHandler>) {
  // A clock the test moves, so the wait after a failure passes at once.
  let now = Date.parse("2026-12-18T10:00:00.000Z")
  const later = () => void (now += 10 * 60_000)
  const store = new MemoryStore(() => new Date(now).toISOString())
  seedDemo(store, Date.now())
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
    const { app, decide } = setup([{ name: "rec", handle: (e) => Effect.sync(() => void seen.push(e)) }])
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

  it("tries again what a handler failed on, until the limit, then leaves it", async () => {
    let calls = 0
    const { app, decide, later } = setup([{ name: "flaky", handle: () => (calls++, Effect.fail("down")) }])
    await decide()
    for (let i = 0; i < MAX_DELIVERY_ATTEMPTS + 3; i++) {
      await app.deliverEvents()
      later()
    }
    expect(calls).toBe(MAX_DELIVERY_ATTEMPTS)
  })

  it("does not call a handler that is down again at once, however often it is nudged", async () => {
    let calls = 0
    const { app, decide } = setup([{ name: "flaky", handle: () => (calls++, Effect.fail("down")) }])
    await decide()
    for (let i = 0; i < 20; i++) await app.deliverEvents()
    expect(calls).toBe(1)
  })

  it("sends a retry only to the handler that has not taken the event", async () => {
    let down = true
    const seen: string[] = []
    const { app, decide, later } = setup([
      { name: "ok", handle: (e) => Effect.sync(() => void seen.push(e.id)) },
      { name: "later", handle: () => (down ? Effect.fail("down") : Effect.void) }
    ])
    await decide()
    await app.deliverEvents()
    later()
    await app.deliverEvents()
    down = false
    later()
    await app.deliverEvents()
    later()
    await app.deliverEvents()
    expect(seen).toEqual([`approval-decided:${approvalId("appr-1")}`])
  })

  it("keeps the events of one run in order when the first fails", async () => {
    const order: string[] = []
    let down = true
    const { app, store, later } = setup([{
      name: "n",
      handle: (e) => e._tag === "RunStarted" && down ? Effect.fail("down") : Effect.sync(() => void order.push(e._tag))
    }])
    const mine = { id: runId("not-in-the-sample-data") }
    await Effect.runPromise(store.insertRunIfAbsent(run(mine)))
    await Effect.runPromise(store.upsertRun(run({ ...mine, status: "succeeded", outcome: "done" })))
    await app.deliverEvents() // RunStarted fails, so RunEnded of the same run waits
    expect(order).toEqual([])
    down = false
    later()
    await app.deliverEvents()
    expect(order).toEqual(["RunStarted", "RunEnded"])
  })

  it("does not make an event of a decision that lost", async () => {
    const seen: DomainEvent[] = []
    const { app, decide } = setup([{ name: "rec", handle: (e) => Effect.sync(() => void seen.push(e)) }])
    await decide()
    expect((await decide()).status).not.toBe(200)
    await app.deliverEvents()
    expect(seen).toHaveLength(1)
  })
})
