import { decodeSpec } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator, type Run } from "../src"
import { jobId, runId, tenantId } from "../src/domain/ids"
import { ChangeHub, type Topic, withChangeEvents } from "../src/edge/events"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
await openSampleRuns(temporal.controller) // the sample runs are going, as in a deployment

async function setup() {
  const { store } = await freshStore({ sample: true })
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
  // One read stays pending until it answers: a read that lost the race against the timer and was asked again would
  // take its chunk with it.
  let pending: ReturnType<typeof reader.read> | undefined
  while (!done(text) && Date.now() < deadline) {
    pending ??= reader.read()
    const next = await Promise.race([pending, new Promise<undefined>((r) => setTimeout(() => r(undefined), 100))])
    if (next) pending = undefined
    if (next && !next.done) text += dec.decode(next.value)
    if (next?.done) break
  }
  void reader.cancel()
  return text
}

describe("live updates (SSE)", () => {
  it("requires authentication", async () => {
    expect((await (await setup()).app.request("/api/events")).status).toBe(401)
  })

  it("tells a tenant's subscriber that approvals and runs changed after a decision, with no data in the event", async () => {
    const { app, as } = await setup()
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
    const { app, as } = await setup()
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
    const { app, as } = await setup()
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

  // The announcing is done by the decorator over a store that really writes: what is announced is what took effect.
  const decorated = async (hub: ChangeHub) => withChangeEvents((await freshStore()).store, hub)
  const run = (id: string, over: Partial<Run> = {}): Run => ({
    id: runId(id),
    tenant: acme,
    agentId: "stock-helper",
    status: "running",
    startedAt: "2026-12-18T10:00:00.000Z",
    requester: "dave",
    summary: {},
    ...over
  })

  it("is told when a remote agent is added, changed or taken away in the console", async () => {
    const hub = new ChangeHub()
    const { hear, heard } = listener()
    hub.subscribe(acme, hear)
    const store = await decorated(hub)
    const peer = {
      id: "stock",
      card: "https://stock.example/card",
      skill: "stock",
      description: "Says what is in stock",
      classification: "internal",
      capability: "stock.ask",
      timeoutSeconds: 60
    } as const
    const made = { tenant: acme, id: "stock", peer, createdBy: "carol", createdAt: "2026-12-18T10:00:00.000Z" }
    await Effect.runPromise(store.insertPeerDefinition(made))
    expect(heard.splice(0)).toEqual(["agents"])
    await Effect.runPromise(store.insertPeerDefinition(made)) // there is one already
    expect(heard.splice(0)).toEqual([])
    await Effect.runPromise(store.updatePeerDefinition({ ...made, peer: { ...peer, timeoutSeconds: 90 } }))
    expect(heard.splice(0)).toEqual(["agents"])
    await Effect.runPromise(store.deletePeerDefinition(acme, "stock"))
    expect(heard).toEqual(["agents"])
  })

  it("is told to read the jobs again when a test starts and when a run ends, not while it goes on", async () => {
    const hub = new ChangeHub()
    const { hear, heard } = listener()
    hub.subscribe(acme, hear)
    const store = await decorated(hub)
    await Effect.runPromise(store.insertTestRun({
      tenant: acme,
      agentId: "stock-helper",
      testId: "t1",
      testVersion: "sha256:t",
      agentVersion: "sha256:a",
      runId: runId("test-run"),
      by: "carol",
      at: "2026-12-18T10:00:00.000Z"
    }))
    expect(heard.splice(0)).toEqual(["jobs"])
    await Effect.runPromise(store.upsertRun(run("plain", { status: "succeeded" })))
    expect(heard.splice(0)).toEqual(["runs"]) // no test's run
    await Effect.runPromise(store.upsertRun(run("trial", { trial: true })))
    expect(heard.splice(0)).toEqual(["runs"])
    await Effect.runPromise(store.upsertRun(run("trial", { trial: true, status: "succeeded" })))
    expect(heard).toEqual(["runs", "jobs"])
  })

  it("is told when an agent or a job made in the console is changed, or a release tested", async () => {
    const hub = new ChangeHub()
    const { hear, heard } = listener()
    hub.subscribe(acme, hear)
    const store = await decorated(hub)
    const spec = await Effect.runPromise(decodeSpec({
      id: "stock-helper",
      name: "Stock helper",
      description: "Says what is out of stock",
      riskTier: "standard",
      instructions: "Answer from the tools.",
      tools: [],
      output: { answer: { type: "string", description: "The answer" } },
      limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
      model: { provider: "ollama", id: "stand-in" }
    }))
    const agent = { tenant: acme, id: "stock-helper", spec, createdBy: "carol", createdAt: "2026-12-18T10:00:00.000Z" }
    const job = await Effect.runPromise(
      decodeJob({
        id: "stock-daily",
        name: "Daily stock",
        agentId: "stock-helper",
        tenant: "acme",
        input: {},
        manual: true
      })
    )
    const jobDefinition = { tenant: acme, id: job.id, job, createdBy: "carol", createdAt: "2026-12-18T10:00:00.000Z" }
    await Effect.runPromise(store.insertAgentDefinition(agent))
    await Effect.runPromise(store.insertJobDefinition(jobDefinition))
    heard.splice(0) // the inserts are announced too; this test is about changes
    await Effect.runPromise(store.updateAgentDefinition(agent))
    await Effect.runPromise(store.updateJobDefinition(jobDefinition))
    await Effect.runPromise(store.insertReleaseTest({
      tenant: acme,
      jobId: job.id,
      release: "sha256:r",
      runId: runId("release-run"),
      by: "mia",
      at: "2026-12-18T10:00:00.000Z"
    }))
    expect(heard).toEqual(["agents", "jobs", "jobs"])

    // A change that did not take effect (nothing of that id to change) is not announced.
    heard.splice(0)
    await Effect.runPromise(store.updateAgentDefinition({ ...agent, id: "nobody" }))
    await Effect.runPromise(store.updateJobDefinition({ ...jobDefinition, id: jobId("nobody") }))
    expect(heard).toEqual([])
  })
})
