import { staticSecrets } from "@agent-platform/arc-config"
import { startPostgres } from "@agent-platform/testing"
import { Effect } from "effect"
import { createHmac } from "node:crypto"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import {
  createHookApp,
  decodeJob,
  jobHashForTest,
  MemoryStore,
  poolQueryable,
  PostgresStore,
  seedDemo,
  TokenBuckets
} from "../src"
import { tenantId } from "../src/domain/ids"
import { releaseOf } from "../src/service"
import { freshTemporal } from "./support/temporal"

// Two API instances on one database, one Temporal: the limit of a hook's runs holds across them.
const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})

const SECRET = "s3cret"
const job = await Effect.runPromise(decodeJob({
  id: "ticket-hook",
  tenant: "acme",
  name: "Ticket hook",
  agentId: "refund-agent",
  input: { channel: "hook" },
  manual: false,
  push: {
    eventType: "com.example.ticket.created",
    secret: "ticket-hook",
    input: { ticketId: "string", priority: "number" },
    ratePerMinute: 600,
    maxConcurrent: 3,
    maxBodyBytes: 2048,
    maxStringLength: 20
  }
}))

const body = (id: string) =>
  JSON.stringify({
    specversion: "1.0",
    id,
    source: "https://tickets.example.com",
    type: "com.example.ticket.created",
    data: { ticketId: id, priority: 1 }
  })
const signed = (raw: string) => {
  const ts = String(Math.floor(Date.now() / 1000))
  return {
    "x-timestamp": ts,
    "x-signature-256": `sha256=${createHmac("sha256", SECRET).update(`${ts}.${raw}`).digest("hex")}`,
    "content-type": "application/cloudevents+json"
  }
}

describe("a hook's limit across API instances", () => {
  it("starts no more runs than the job allows, however the events are spread over two instances", async () => {
    const url = await postgres.database()
    const make = () => {
      const pool = new pg.Pool({ connectionString: url, max: 10 })
      pool.on("error", () => {})
      pools.push(pool)
      return new PostgresStore(poolQueryable(pool))
    }
    const one = make()
    const two = make()
    await Effect.runPromise(one.ensureSchema())
    const sample = new MemoryStore()
    seedDemo(sample, Date.now())
    for (const a of sample.agents) await Effect.runPromise(one.upsertAgent(a))
    await Effect.runPromise(
      one.putAdmission({
        tenant: tenantId("acme"),
        jobId: job.id,
        definitionHash: jobHashForTest(job),
        release: releaseOf(job, sample.agents.find((a) => a.id === job.agentId), [], sample.agents).hash,
        grants: { view: [], edit: [], run: [] },
        waivedTools: [],
        approvedBy: "mia",
        approvedAt: "2026-12-13T10:00:00.000Z"
      })
    )
    const { controller, probe } = await freshTemporal() // one Temporal for both
    // Starting takes a moment, as it does with Temporal: that is the window in which another instance could count too.
    const start = controller.start.bind(controller)
    controller.start = (...args) => Effect.andThen(Effect.sleep("40 millis"), start(...args))
    const app = (store: PostgresStore) =>
      createHookApp({
        jobs: [job],
        store,
        controller,
        secrets: staticSecrets({ "ticket-hook": [SECRET] }),
        buckets: new TokenBuckets()
      })
    const apps = [app(one), app(two)]
    const post = (i: number) => {
      const raw = body(`evt-${i}`)
      return apps[i % 2]!.request("/hooks/ticket-hook", { method: "POST", body: raw, headers: signed(raw) })
    }
    const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => post(i)))
    const statuses = answers.map((r) => r.status).sort()
    expect(statuses.filter((s) => s === 202)).toHaveLength(3)
    expect(statuses.filter((s) => s === 429)).toHaveLength(9)
    expect(await probe.started()).toHaveLength(3)
  })
})
