import type { Run, RunStatus, TenantId } from "@agent-platform/contracts"
import { TelemetryLive } from "@agent-platform/telemetry"
import { ConfigProvider, Effect, Layer, Schema } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it, vi } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { MAX_DELIVERY_ATTEMPTS } from "../src/domain/events"
import { jobId, runId, tenantId } from "../src/domain/ids"
import { manualRunId } from "../src/domain/run-ids"
import { poolsOf, type Scopes, ScopesSchema } from "../src/domain/scopes"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// What says how many workers there are to be: whether a tenant's has something to do, asked by the installers of the
// machines, and the number that a group of machines follows.

const [acme, globex] = ["acme", "globex"].map(tenantId) as [TenantId, TenantId]
const none = { teams: [], secrets: [] }
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { ...none, secrets: ["kb-acme" as never] }, globex: none, initech: { ...none, pool: "apart" } }
}

let n = 0
const runOf = (tenant: TenantId, status: RunStatus, over: Partial<Run> = {}): Run => ({
  id: runId(`run-w${n++}`),
  agentId: "a",
  tenant,
  requester: "bob",
  status,
  startedAt: new Date().toISOString(),
  summary: {},
  ...over
})

const setup = async (telemetry?: ReturnType<typeof TelemetryLive>) => {
  const { store } = await freshStore()
  const { controller } = await freshTemporal()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    scopes,
    ingestTokens: { acme: "acme-worker" },
    installerTokens: { acme: "acme-installer", globex: "globex-installer" },
    ...(telemetry ? { telemetry } : {})
  })
  const ask = (path: string, token = "acme-installer") =>
    app.request(`/installer/worker/${path}`, { headers: { "x-installer-token": token } })
  const hasWork = async () => ((await (await ask("work?tenant=acme")).json()) as { atWork: boolean }).atWork
  const sources = async () => ((await (await ask("sources?tenant=acme")).json()) as { version: string }).version
  const carol = async (method: string, path: string, body: unknown) => {
    const r = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue("carol", Date.now())}`, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
    expect(r.status, await r.clone().text()).toBe(200)
  }
  const put = (r: Run) => Effect.runPromise(store.upsertRun(r))
  return { app, store, controller, ask, hasWork, sources, carol, put }
}

describe("whether a tenant's worker has something to do", () => {
  it("is so while a run is at work or was just started, and not while all of them wait for a person", async () => {
    const t = await setup()
    expect(await t.hasWork()).toBe(false)
    const run = runOf(acme, "running")
    await t.put(run)
    expect(await t.hasWork()).toBe(true)
    await t.put({ ...run, status: "waiting_approval" })
    expect(await t.hasWork()).toBe(false)
    await t.put(runOf(globex, "running"))
    expect(await t.hasWork()).toBe(false)
    await Effect.runPromise(t.store.insertRunIfAbsent(runOf(acme, "queued")))
    expect(await t.hasWork()).toBe(true)
  })

  it("is so when only Temporal knows: of a run that nothing has reported, and of an answer to one", async () => {
    const t = await setup()
    // As a schedule starts one. No worker is there to report it.
    await Effect.runPromise(
      t.controller.start(manualRunId(jobId("nightly"), "1"), { agentId: "a", tenant: acme, requester: "x", input: {} })
    )
    await vi.waitFor(async () => expect(await t.hasWork()).toBe(true), { timeout: 15_000, interval: 250 })
    const other = (await (await t.ask("work?tenant=globex", "globex-installer")).json()) as { atWork: boolean }
    expect(other.atWork).toBe(false)
  })

  it("is told to the installer of that tenant's machines alone", async () => {
    const t = await setup()
    for (const path of ["work", "sources"]) {
      expect((await t.ask(`${path}?tenant=globex`)).status).toBe(403)
      expect((await t.ask(`${path}?tenant=acme`, "acme-worker")).status).toBe(403)
      expect((await t.ask(path)).status).toBe(400)
    }
  })
})

describe("the version of what a worker reads", () => {
  it("is another after each change that it would take up, and the same otherwise", async () => {
    const t = await setup()
    const seen = [await t.sources()]
    const changes = async (what: () => Promise<unknown>) => {
      await what()
      const now = await t.sources()
      expect(seen).not.toContain(now)
      expect(await t.sources()).toBe(now)
      seen.push(now)
    }
    await changes(() =>
      t.carol("POST", "/api/integrations", {
        id: "stock",
        baseUrl: "https://stock.example",
        document: {
          openapi: "3.0.0",
          info: { title: "Stock" },
          paths: { "/items": { get: { operationId: "listItems" } } }
        },
        operations: [{ id: "listItems", description: "Items", classification: "internal" }]
      })
    )
    const skill = { id: "house-rules", description: "How we answer", text: "Be brief." }
    await changes(() => t.carol("POST", "/api/definitions/skills", skill))
    await changes(() => t.carol("PUT", "/api/definitions/skills/house-rules", { ...skill, text: "Be kind." }))
    const agent = {
      id: "stock-helper",
      name: "Stock helper",
      description: "Says what is out of stock",
      riskTier: "standard",
      instructions: "Answer from the tools.",
      tools: ["stock.listItems"],
      output: { answer: { type: "string", description: "The answer" } },
      limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
      model: { provider: "ollama", id: "stand-in" }
    }
    await changes(() => t.carol("POST", "/api/definitions/agents", agent))
    // A source that had no key may be served from now on.
    await changes(() =>
      Effect.runPromise(t.store.putBinding({
        tenant: acme,
        level: "tenant",
        scopeId: "",
        slot: "mcp.kb.password",
        secret: "kb-acme",
        allowOverride: false,
        setBy: "carol",
        setAt: new Date().toISOString()
      }))
    )
    const last = await t.sources()
    await t.put(runOf(acme, "running"))
    expect(await t.sources()).toBe(last)
  })
})

describe("pools", () => {
  it("are named by the tenants, and one is everybody's who names none", () => {
    expect([...poolsOf(scopes)]).toEqual([["shared", ["acme", "globex"]], ["apart", ["initech"]]])
    const named = (pool: string) => Schema.is(ScopesSchema)({ ...scopes, tenants: { acme: { ...none, pool } } })
    expect(["apart", "eu-2"].map(named)).toEqual([true, true])
    expect(["", "a b", "Apart", "../x"].map(named)).toEqual([false, false, false, false])
  })

  it("are measured by their busiest tenant, for OpenTelemetry, and so are the events that wait for a person", async () => {
    const points: Array<{ pool: string; runs: number }> = []
    const parked: number[] = []
    const server = createServer((req, res) => {
      let body = ""
      req.on("data", (d) => (body += d))
      req.on("end", () => {
        if (req.url?.endsWith("/v1/metrics")) {
          const all = JSON.parse(body).resourceMetrics.flatMap((r: any) =>
            r.scopeMetrics.flatMap((s: any) => s.metrics)
          )
          for (const p of all.find((m: any) => m.name === "agent_platform.pool.runs_at_work")?.gauge.dataPoints ?? []) {
            points.push({ pool: p.attributes[0].value.stringValue, runs: Number(p.asDouble ?? p.asInt) })
          }
          for (const p of all.find((m: any) => m.name === "agent_platform.events.parked")?.gauge.dataPoints ?? []) {
            parked.push(Number(p.asDouble ?? p.asInt))
          }
        }
        res.setHeader("content-type", "application/json").end("{}")
      })
    })
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
    const t = await setup(
      TelemetryLive("test-api").pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
          OTEL_EXPORTER_OTLP_ENDPOINT: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          OTEL_METRICS_EXPORTER: "otlp"
        })))
      )
    )
    const lead = runOf(acme, "running")
    for (const r of [lead, runOf(acme, "running", { parent: lead.id }), runOf(globex, "running")]) await t.put(r)
    for (let n = 0; n < MAX_DELIVERY_ATTEMPTS; n++) {
      await Effect.runPromise(t.store.eventFailed(`run-started:${lead.id}`))
    }
    await t.app.measure()
    await t.app.dispose() // what is measured leaves at the latest now
    server.closeAllConnections()
    server.close()
    expect(points.slice(-2).sort((a, b) => a.pool.localeCompare(b.pool)))
      .toEqual([{ pool: "apart", runs: 0 }, { pool: "shared", runs: 2 }])
    expect(parked.at(-1)).toBe(1)
  })
})
