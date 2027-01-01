import { staticSecrets } from "@agent-platform/arc-config"
import { Effect, ManagedRuntime } from "effect"
import { TestClock } from "effect/testing"
import { createHmac } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHookApp, decodeJob, hookRunId, type Job, jobHashForTest, seedDemoInto, TokenBuckets } from "../src"
import { noDataSources } from "../src/catalog/data-sources"
import { noPeers } from "../src/catalog/peers"
import { noPlugins } from "../src/catalog/plugins"
import { noSkills } from "../src/catalog/skills"
import { jobId, runId, tenantId } from "../src/domain/ids"
import { noScopes } from "../src/domain/scopes"
import { releaseOf } from "../src/service"
import { sourcesOf } from "../src/service/sources"
import type { Store } from "../src/store/store"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const NOW = 1_800_000_000
const SECRET = "s3cret"
const base = {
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
    ratePerMinute: 2,
    maxConcurrent: 2,
    maxBodyBytes: 2048,
    maxStringLength: 20
  }
}
const event = (over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  specversion: "1.0",
  id: "evt-1",
  source: "https://tickets.example.com",
  type: "com.example.ticket.created",
  data: { ticketId: "T-100", priority: 2, extra: "dropped", ...data },
  ...over
})
const signed = (body: string, o: { secret?: string; ts?: number; header?: string } = {}) => {
  const ts = String(o.ts ?? NOW)
  return {
    "x-timestamp": ts,
    "x-signature-256": o.header ??
      `sha256=${createHmac("sha256", o.secret ?? SECRET).update(`${ts}.${body}`).digest("hex")}`,
    "content-type": "application/cloudevents+json"
  }
}

let clock: ManagedRuntime.ManagedRuntime<TestClock.TestClock, never>
let job: Job,
  store: Store,
  controller: Awaited<ReturnType<typeof freshTemporal>>["controller"],
  probe: Awaited<ReturnType<typeof freshTemporal>>["probe"],
  app: ReturnType<typeof createHookApp>
const setup = async (secrets: string[] = [SECRET], jobOver: Record<string, unknown> = {}) => {
  job = await Effect.runPromise(decodeJob({ ...base, ...jobOver }))
  store = (await freshStore()).store
  await Effect.runPromise(seedDemoInto(store, Date.now()))
  const agents = await Effect.runPromise(store.listAgents(tenantId("acme")))
  await Effect.runPromise(
    store.putAdmission({
      tenant: tenantId("acme"),
      jobId: job.id,
      definitionHash: jobHashForTest(job),
      release: releaseOf(job, agents.find((a) => a.id === job.agentId), [], agents).hash,
      grants: { view: [], edit: [], run: [] },
      waivedTools: [],
      approvedBy: "mia",
      approvedAt: "2026-12-13T10:00:00.000Z"
    })
  )
  ;({ controller, probe } = await freshTemporal())
  await clock?.dispose()
  clock = ManagedRuntime.make(TestClock.layer()) // the hook app reads time from Effect's Clock
  await clock.runPromise(TestClock.setTime(NOW * 1000))
  app = createHookApp({
    jobs: [job],
    store,
    controller,
    secrets: staticSecrets({ "ticket-hook": secrets }),
    run: (program) => clock.runPromise(program),
    buckets: new TokenBuckets()
  })
}
const post = (body: unknown, headers?: Record<string, string>) => {
  const raw = typeof body === "string" ? body : JSON.stringify(body)
  return app.request("/hooks/ticket-hook", { method: "POST", body: raw, headers: headers ?? signed(raw) })
}
beforeEach(() => setup())
afterEach(async () => {
  await clock?.dispose()
})

describe("hook ingress: what was admitted", () => {
  it("is closed once its agent reads an API that the admission did not cover", async () => {
    const refundAgent = (await Effect.runPromise(store.listAgents(tenantId("acme")))).find((a) =>
      a.id === "refund-agent"
    )!
    await Effect.runPromise(
      store.upsertAgent({ ...refundAgent, tools: [{ ...refundAgent.tools[0]!, name: "parcels.getParcel" }] })
    )
    await Effect.runPromise(store.insertIntegration({
      tenant: tenantId("acme"),
      id: "parcels",
      title: "Parcels",
      baseUrl: "https://api.parcels.example",
      tools: [{
        name: "parcels.getParcel",
        operationId: "getParcel",
        path: "/parcels/{id}",
        description: "A parcel",
        classification: "internal",
        capability: "parcels.read",
        parameters: []
      }],
      createdBy: "carol",
      createdAt: "2026-12-13T10:00:00.000Z"
    }))
    expect((await post(event())).status).toBe(404)
    expect(await probe.started()).toEqual([])
  })
})

describe("hook ingress: an agent that asks a remote agent of the console", () => {
  it("is open while the remote agent is as admitted, and closed once it changed", async () => {
    const acme = tenantId("acme")
    const peer = {
      id: "forecast",
      card: "https://forecast.example/card",
      skill: "forecast",
      description: "Forecasts demand",
      classification: "internal",
      capability: "forecast.ask",
      timeoutSeconds: 60
    } as const
    const made = { tenant: acme, id: "forecast", peer, createdBy: "carol", createdAt: "2026-12-13T10:00:00.000Z" }
    await Effect.runPromise(store.insertPeerDefinition(made))
    const [admission] = await Effect.runPromise(store.listAdmissions(acme))
    const before = (await Effect.runPromise(store.listAgents(acme))).find((a) => a.id === "refund-agent")!
    await Effect.runPromise(store.upsertAgent({ ...before, peers: ["forecast"] }))
    const agents = await Effect.runPromise(store.listAgents(acme))
    const sources = sourcesOf(acme, {
      integrations: [],
      scopes: noScopes,
      dataSources: noDataSources,
      plugins: noPlugins,
      grants: [],
      skills: noSkills,
      peers: noPeers,
      madeSkills: [],
      madePeers: [made]
    })
    const release = releaseOf(job, agents.find((a) => a.id === "refund-agent"), sources, agents)
    expect(release.content.integrations).toHaveProperty("peer:forecast")
    await Effect.runPromise(store.putAdmission({ ...admission!, release: release.hash }))
    expect((await post(event())).status).toBe(202)
    await Effect.runPromise(
      store.updatePeerDefinition({ ...made, peer: { ...peer, card: "https://other.example/card" } })
    )
    expect((await post(event({ id: "evt-2" }))).status).toBe(404)
  })
})

describe("hook ingress: accepting", () => {
  // A console job that was deleted leaves its id free for another tenant, in a process that still counts its calls.
  it("counts each tenant's events apart, also under a job id another had", async () => {
    const globex = tenantId("globex")
    const theirs = await Effect.runPromise(decodeJob({ ...base, tenant: "globex" }))
    const agent = (await Effect.runPromise(store.listAgents(tenantId("acme")))).find((a) => a.id === "refund-agent")!
    await Effect.runPromise(store.upsertAgent({ ...agent, tenant: globex }))
    const agents = await Effect.runPromise(store.listAgents(globex))
    await Effect.runPromise(store.putAdmission({
      tenant: globex,
      jobId: theirs.id,
      definitionHash: jobHashForTest(theirs),
      release: releaseOf(theirs, agents.find((a) => a.id === theirs.agentId), [], agents).hash,
      grants: { view: [], edit: [], run: [] },
      waivedTools: [],
      approvedBy: "mia",
      approvedAt: "2026-12-13T10:00:00.000Z"
    }))
    const buckets = new TokenBuckets()
    const appFor = (of: Job) =>
      createHookApp({
        jobs: [of],
        store,
        controller,
        secrets: staticSecrets({ "ticket-hook": [SECRET] }),
        run: (program) => clock.runPromise(program),
        buckets
      })
    app = appFor(job)
    expect((await post(event())).status).toBe(202)
    expect((await post(event({ id: "evt-2" }))).status).toBe(202)
    expect((await post(event({ id: "evt-3" }))).status).toBe(429)
    app = appFor(theirs)
    expect((await post(event({ id: "evt-4" }))).status).toBe(202)
  })

  it("does not take over a run another tenant's job of the same name started and nobody recorded", async () => {
    const id = hookRunId("ticket-hook", "evt-1")
    const theirs = { agentId: "a", tenant: tenantId("globex"), requester: "hook:ticket-hook", input: {} }
    await Effect.runPromise(controller.start(id, theirs))
    expect((await post(event())).status).toBe(409)
    expect(await Effect.runPromise(store.getRun(id))).toBeUndefined()
  })

  it("starts a run from a signed CloudEvent: declared fields only, fixed input kept, requester is the hook, no waivers", async () => {
    const res = await post(event())
    expect(res.status).toBe(202)
    const { runId, duplicate } = await res.json()
    expect(runId).toBe(hookRunId("ticket-hook", "evt-1"))
    expect(duplicate).toBe(false)
    expect(await probe.started()).toEqual([{
      runId,
      agentId: "refund-agent",
      tenant: tenantId("acme"),
      requester: "hook:ticket-hook",
      jobId: "ticket-hook",
      jobVersion: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      release: { id: expect.stringMatching(/^sha256:[0-9a-f]{64}$/) },
      input: { channel: "hook", ticketId: "T-100", priority: 2 }
    }])
    expect((await probe.started())[0]).not.toHaveProperty("approvalWaivers")
    expect((await Effect.runPromise(store.listAudit(runId))).map((a) => a.outcome)).toEqual([
      "ticket-hook by hook (event evt-1)"
    ])
  })

  it("a redelivery of the same event id is acknowledged but not run again", async () => {
    await post(event())
    const again = await post(event())
    expect(again.status).toBe(202)
    expect((await again.json()).duplicate).toBe(true)
    expect(await probe.started()).toHaveLength(1)
  })

  it("accepts the next secret while one is being rotated in", async () => {
    await setup(["old-secret", "new-secret"])
    expect((await post(event(), signed(JSON.stringify(event()), { secret: "new-secret" }))).status).toBe(202)
  })
})

describe("hook ingress: authentication", () => {
  it("rejects a wrong signature, a missing signature, a stale timestamp, and a signature for another body", async () => {
    const raw = JSON.stringify(event())
    expect((await post(raw, signed(raw, { secret: "other" }))).status).toBe(401)
    expect((await post(raw, { "x-timestamp": String(NOW) })).status).toBe(401)
    expect((await post(raw, signed(raw, { ts: NOW - 301 }))).status).toBe(401)
    expect((await post(raw, signed(raw, { ts: NOW + 301 }))).status).toBe(401)
    expect((await post(raw, { ...signed("different body") })).status).toBe(401)
    expect(await probe.started()).toEqual([])
  })

  it("fails closed with 503 when the secret is not configured, and does not leak that a hook exists to the unadmitted", async () => {
    await setup([])
    expect((await post(event())).status).toBe(503)
    expect(await probe.started()).toEqual([])
  })

  it("answers 404 for an unknown hook, a job without a hook, a job that is not admitted, and a stale admission", async () => {
    expect((await app.request("/hooks/nope", { method: "POST", body: "{}" })).status).toBe(404)
    await Effect.runPromise(store.deleteAdmission(tenantId("acme"), jobId("ticket-hook")))
    expect((await post(event())).status).toBe(404)
    await setup()
    await Effect.runPromise(
      store.putAdmission({
        tenant: tenantId("acme"),
        jobId: jobId("ticket-hook"),
        definitionHash: "sha256:old",
        release: "sha256:old",
        grants: { view: [], edit: [], run: [] },
        waivedTools: [],
        approvedBy: "mia",
        approvedAt: "2026-12-13T10:00:00.000Z"
      })
    )
    expect((await post(event())).status).toBe(404)
    expect(await probe.started()).toEqual([])
  })
})

describe("hook ingress: validation", () => {
  it.each([
    ["not JSON", "{nope", 400],
    ["not a CloudEvent", JSON.stringify({ hello: "world" }), 400],
    ["another event type", JSON.stringify(event({ type: "com.example.other" })), 422],
    ["a field of the wrong type", JSON.stringify(event({}, { priority: "high" })), 422],
    ["a missing declared field", JSON.stringify(event({ data: { ticketId: "T-1" } })), 422],
    ["a string over the limit", JSON.stringify(event({}, { ticketId: "x".repeat(21) })), 422]
  ])("rejects %s", async (_, raw, status) => {
    expect((await post(raw as string)).status).toBe(status)
    expect(await probe.started()).toEqual([])
  })

  it("refuses a body over the size cap without reading further", async () => {
    const raw = JSON.stringify(event({}, { ticketId: "x".repeat(3000) }))
    expect((await post(raw)).status).toBe(413)
  })
})

describe("hook ingress: throttling and parallelism", () => {
  it("throttles per hook with Retry-After, and refills over time", async () => {
    await setup([SECRET], { push: { ...base.push, maxConcurrent: 10 } })
    expect((await post(event({ id: "a" }))).status).toBe(202)
    expect((await post(event({ id: "b" }))).status).toBe(202)
    const limited = await post(event({ id: "c" }))
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
    // ratePerMinute 2: one token per 30 s
    await clock.runPromise(TestClock.adjust("30 seconds"))
    expect((await post(event({ id: "c" }))).status).toBe(202)
  })

  it("unauthenticated calls do not use up the producer's budget", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post(event(), signed(JSON.stringify(event()), { secret: "wrong" }))).status).toBe(401)
    }
    expect((await post(event({ id: "a" }))).status).toBe(202)
  })

  it("counts a run from the moment it is started, so events arriving together keep to the cap", async () => {
    await setup([SECRET], { push: { ...base.push, ratePerMinute: 100 } })
    // A member of a lead's team is part of that run, not one more.
    await Effect.runPromise(
      store.upsertRun({
        id: runId("member"),
        tenant: tenantId("acme"),
        agentId: "refund-agent",
        status: "running",
        startedAt: "2026-12-13T10:00:00.000Z",
        requester: "hook:ticket-hook",
        summary: {},
        parent: runId("lead")
      })
    )
    // No worker has reported anything yet.
    const answers = await Promise.all(["a", "b", "c", "d"].map((id) => post(event({ id }))))
    expect(answers.map((r) => r.status).sort()).toEqual([202, 202, 429, 429])
    expect(await probe.started()).toHaveLength(2)
    // One already taken is acknowledged again, full or not.
    const taken = ["a", "b", "c", "d"][answers.findIndex((r) => r.status === 202)]!
    const again = await post(event({ id: taken }))
    expect(again.status).toBe(202)
    expect(await again.json()).toMatchObject({ duplicate: true })
  })

  it("caps runs in progress: over the cap the hook answers 429 until one finishes", async () => {
    await setup([SECRET], { push: { ...base.push, ratePerMinute: 100 } })
    for (const id of ["r1", "r2"]) {
      await Effect.runPromise(
        store.upsertRun({
          id: runId(id),
          tenant: tenantId("acme"),
          agentId: "refund-agent",
          status: "waiting_approval",
          startedAt: "2026-12-13T10:00:00.000Z",
          requester: "hook:ticket-hook",
          summary: {}
        })
      )
    }
    expect((await post(event({ id: "x" }))).status).toBe(429)
    await Effect.runPromise(
      store.upsertRun({
        id: runId("r1"),
        tenant: tenantId("acme"),
        agentId: "refund-agent",
        status: "succeeded",
        startedAt: "2026-12-13T10:00:00.000Z",
        requester: "hook:ticket-hook",
        summary: {}
      })
    )
    expect((await post(event({ id: "x" }))).status).toBe(202)
  })
})

describe("hook definitions", () => {
  const ok = (over: Record<string, unknown>) =>
    Effect.runPromise(Effect.result(decodeJob({ ...base, ...over }))).then((r) => r._tag === "Success")
  it("require explicit limits and a secret name, and forbid fields that collide with fixed input", async () => {
    expect(await ok({})).toBe(true)
    expect(await ok({ push: { ...base.push, ratePerMinute: undefined } })).toBe(false)
    expect(await ok({ push: { ...base.push, maxConcurrent: 0 } })).toBe(false)
    expect(await ok({ push: { ...base.push, secret: "has space" } })).toBe(false)
    expect(await ok({ input: { ticketId: "fixed" } })).toBe(false)
  })
})

describe("hook ingress: events as Stripe sends them", () => {
  const WHSEC = "whsec_test_secret"
  const paid = (over: Record<string, unknown> = {}, object: Record<string, unknown> = {}) => ({
    id: "evt_1Paid",
    object: "event",
    type: "checkout.session.completed",
    livemode: false,
    data: {
      object: {
        id: "cs_test_1",
        object: "checkout.session",
        amount_total: 21200,
        currency: "aud",
        client_reference_id: "FL-SYD-MEL-1",
        customer_details: { email: "dave@example.com" },
        ...object
      }
    },
    ...over
  })
  // As Stripe signs: an HMAC of "<t>.<body>" with the endpoint's secret, given as t=...,v1=...
  const stripeSigned = (body: string, o: { secret?: string; ts?: number; extra?: string } = {}) => {
    const t = String(o.ts ?? NOW)
    const v1 = createHmac("sha256", o.secret ?? WHSEC).update(`${t}.${body}`).digest("hex")
    return { "stripe-signature": `t=${t},${o.extra ?? ""}v1=${v1}`, "content-type": "application/json" }
  }
  const stripePush = {
    ...base.push,
    format: "stripe",
    eventType: "checkout.session.completed",
    secret: "hook-acme-stripe",
    input: { id: "string", amount_total: "number", client_reference_id: "string" },
    maxStringLength: 100,
    ratePerMinute: 30,
    maxConcurrent: 10
  }
  const postStripe = (body: unknown, headers?: Record<string, string>) => {
    const raw = JSON.stringify(body)
    return app.request("/hooks/ticket-hook", { method: "POST", body: raw, headers: headers ?? stripeSigned(raw) })
  }

  it("starts a run from the object of a signed event, one run per event id", async () => {
    await setup([WHSEC], { push: stripePush })
    app = createHookApp({
      jobs: [job],
      store,
      controller,
      secrets: staticSecrets({ "hook-acme-stripe": [WHSEC] }),
      run: (program) => clock.runPromise(program)
    })
    const res = await postStripe(paid())
    expect(res.status).toBe(202)
    expect((await probe.started())[0]).toMatchObject({
      runId: hookRunId("ticket-hook", "evt_1Paid"),
      requester: "hook:ticket-hook",
      input: { channel: "hook", id: "cs_test_1", amount_total: 21200, client_reference_id: "FL-SYD-MEL-1" }
    })
    // Stripe sends an event again until it gets a 2xx: the same event is one run.
    expect(await (await postStripe(paid())).json()).toMatchObject({ duplicate: true })
    expect(await probe.started()).toHaveLength(1)
  })

  it("refuses a wrong or stale signature, a CloudEvent's headers, another type and a missing field", async () => {
    await setup([WHSEC], { push: stripePush })
    app = createHookApp({
      jobs: [job],
      store,
      controller,
      secrets: staticSecrets({ "hook-acme-stripe": [WHSEC] }),
      run: (program) => clock.runPromise(program)
    })
    const raw = JSON.stringify(paid())
    const as = async (headers: Record<string, string>) =>
      (await app.request("/hooks/ticket-hook", { method: "POST", body: raw, headers })).status
    expect(await as(stripeSigned(raw, { secret: "whsec_other" }))).toBe(401)
    expect(await as(stripeSigned(raw, { ts: NOW - 301 }))).toBe(401)
    expect(await as(stripeSigned(`${raw} `))).toBe(401)
    expect(await as(signed(raw, { secret: WHSEC }))).toBe(401) // our scheme is not Stripe's
    expect(await as({ "stripe-signature": `t=${NOW},v0=abc` })).toBe(401)
    // A signature among others (Stripe lists one per active secret) is enough.
    expect(await as(stripeSigned(raw, { extra: "v1=0000," }))).toBe(202)
    expect((await postStripe(paid({ id: "evt_2", type: "invoice.paid" }))).status).toBe(422)
    expect((await postStripe(paid({ id: "evt_3" }, { client_reference_id: null }))).status).toBe(422)
    expect((await postStripe({ id: "evt_4", type: "checkout.session.completed" })).status).toBe(400)
  })
})

describe("hook ingress: jobs made in the console", () => {
  const scopes = {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: { acme: { teams: [], secrets: [], hookSecrets: ["ticket-hook"] } }
  } as const
  const madeInConsole = async (o: { scopes?: unknown } = {}) => {
    const fromFile = job
    await Effect.runPromise(store.insertJobDefinition({
      tenant: tenantId("acme"),
      id: fromFile.id,
      job: fromFile,
      createdBy: "carol",
      createdAt: "2026-12-13T10:00:00.000Z"
    }))
    app = createHookApp({
      jobs: [],
      store,
      controller,
      scopes: (o.scopes ?? scopes) as never,
      secrets: staticSecrets({ "ticket-hook": [SECRET] }),
      run: (program) => clock.runPromise(program)
    })
  }

  it("serves the hook of an admitted console job, read from the store at each call", async () => {
    await madeInConsole()
    expect((await post(event())).status).toBe(202)
    await Effect.runPromise(store.deleteJobDefinition(tenantId("acme"), jobId("ticket-hook")))
    expect((await post(event({ id: "evt-2" }))).status).toBe(404)
  })

  it("will not use a secret the tenant may no longer use for hooks", async () => {
    await madeInConsole({ scopes: { ...scopes, tenants: { acme: { teams: [], secrets: ["ticket-hook"] } } } })
    expect((await post(event())).status).toBe(503)
    expect(await probe.started()).toEqual([])
  })
})
