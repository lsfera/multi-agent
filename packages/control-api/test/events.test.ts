import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, seedDemo } from "../src"
import { tenantId } from "../src/domain/ids"
import { ChangeHub, type Topic, withChangeEvents } from "../src/edge/events"
import type { Store } from "../src/store/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
await openSampleRuns(temporal.controller) // the sample runs are going, as in a deployment

function setup() {
  const store = new MemoryStore()
  seedDemo(store, Date.now())
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({ store, auth: devAuth, devAuth, controller: temporal.controller, ingestToken: "ingest" })
  const as = (userId: string) => ({
    authorization: `Bearer ${devAuth.issue(userId, Date.now())}`,
    "content-type": "application/json"
  })
  return { app, as }
}

/** Reads the stream until `done` returns true or the timeout passes; returns the text read. */
async function readUntil(res: Response, done: (text: string) => boolean, ms = 1500) {
  const reader = res.body!.getReader()
  const dec = new TextDecoder()
  let text = ""
  const deadline = Date.now() + ms
  while (!done(text) && Date.now() < deadline) {
    const next = await Promise.race([reader.read(), new Promise<undefined>((r) => setTimeout(() => r(undefined), 100))])
    if (next && !next.done) text += dec.decode(next.value)
    if (next?.done) break
  }
  void reader.cancel()
  return text
}

describe("live updates (SSE)", () => {
  it("requires authentication", async () => {
    expect((await setup().app.request("/api/events")).status).toBe(401)
  })

  it("tells a tenant's subscriber that approvals and runs changed after a decision, with no data in the event", async () => {
    const { app, as } = setup()
    const stream = await app.request("/api/events", { headers: as("alice") })
    expect(stream.headers.get("content-type")).toContain("text/event-stream")
    const reading = readUntil(stream, (t) => t.includes("data: approvals") && t.includes("data: runs"))
    await new Promise((r) => setTimeout(r, 50))
    const decided = await app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true })
    })
    expect(decided.status).toBe(200)
    const text = await reading
    expect(text).toContain("event: ready")
    expect(text).toContain("event: changed\ndata: approvals")
    expect(text).toContain("event: changed\ndata: runs")
    expect(text).not.toContain("order-123")
  })

  it("does not notify another tenant", async () => {
    const { app, as } = setup()
    const other = await app.request("/api/events", { headers: as("zed") })
    const reading = readUntil(other, (t) => t.includes("changed"), 400)
    await new Promise((r) => setTimeout(r, 50))
    await app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true })
    })
    expect(await reading).not.toContain("changed")
  })

  it("does not notify when a decision loses the race (nothing changed)", async () => {
    const { app, as } = setup()
    await app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true })
    })
    const stream = await app.request("/api/events", { headers: as("alice") })
    const reading = readUntil(stream, (t) => t.includes("changed"), 400)
    await new Promise((r) => setTimeout(r, 50))
    expect(
      (await app.request("/api/approvals/appr-1/decision", {
        method: "POST",
        headers: as("alice"),
        body: JSON.stringify({ approved: true })
      })).status
    ).toBe(409)
    expect(await reading).not.toContain("changed")
  })
})

const acme = tenantId("acme")
const listener = () => {
  const heard: Topic[] = []
  return { heard, hear: (t: Topic) => void heard.push(t) }
}

describe("the hub of change events", () => {
  it("still tells a listener that came after another left, however often that one is taken off", () => {
    const hub = new ChangeHub()
    const gone = listener()
    const off = hub.subscribe(acme, gone.hear)
    off() // the stream was aborted
    const here = listener()
    hub.subscribe(acme, here.hear)
    off() // and its handler ends, up to a heartbeat later
    hub.publish(acme, "agents")
    expect(here.heard).toEqual(["agents"])
    expect(gone.heard).toEqual([])
  })

  it("is told to read the jobs again when a test starts and when a run ends, not while it goes on", async () => {
    const hub = new ChangeHub()
    const { hear, heard } = listener()
    hub.subscribe(acme, hear)
    const inner: Store = new MemoryStore()
    const store = withChangeEvents({
      ...inner,
      upsertRun: () => Effect.succeed(true),
      insertTestRun: () => Effect.void
    }, hub)
    await Effect.runPromise(store.insertTestRun({ tenant: acme } as never))
    expect(heard.splice(0)).toEqual(["jobs"])
    await Effect.runPromise(store.upsertRun({ tenant: acme, status: "succeeded" } as never))
    expect(heard.splice(0)).toEqual(["runs"]) // no test's run
    await Effect.runPromise(store.upsertRun({ tenant: acme, status: "running", trial: true } as never))
    expect(heard.splice(0)).toEqual(["runs"])
    await Effect.runPromise(store.upsertRun({ tenant: acme, status: "succeeded", trial: true } as never))
    expect(heard).toEqual(["runs", "jobs"])
  })

  it("is told when an agent or a job made in the console is changed, or a release tested", async () => {
    const hub = new ChangeHub()
    const { hear, heard } = listener()
    hub.subscribe(acme, hear)
    const inner: Store = new MemoryStore()
    const store = withChangeEvents({
      ...inner,
      updateAgentDefinition: () => Effect.succeed(true),
      updateJobDefinition: () => Effect.succeed(true),
      insertReleaseTest: () => Effect.void
    }, hub)
    await Effect.runPromise(store.updateAgentDefinition({ tenant: acme } as never))
    await Effect.runPromise(store.updateJobDefinition({ tenant: acme } as never))
    await Effect.runPromise(store.insertReleaseTest({ tenant: acme } as never))
    expect(heard).toEqual(["agents", "jobs", "jobs"])

    // A change that did not take effect is not announced.
    const lost = withChangeEvents({
      ...inner,
      updateAgentDefinition: () => Effect.succeed(false),
      updateJobDefinition: () => Effect.succeed(false)
    }, hub)
    await Effect.runPromise(lost.updateAgentDefinition({ tenant: acme } as never))
    await Effect.runPromise(lost.updateJobDefinition({ tenant: acme } as never))
    expect(heard).toHaveLength(3)
  })
})
