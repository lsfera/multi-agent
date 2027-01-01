import { Limits, Reporter } from "@agent-platform/arc-runtime"
import { CedarLive } from "@agent-platform/cedar"
import { controlApiLimits, httpReporter, postAgentRegistration } from "@agent-platform/control-client"
import { TelemetryLive } from "@agent-platform/telemetry"
import { ConfigProvider, Effect, Layer } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { beforeEach, describe, expect, it } from "vitest"
import { storeReporterLayer } from "../src"
import { createApp, demoUsers, DevAuthenticator, type Run } from "../src"
import { isAllowed as isAllowedEffect } from "../src/domain/authz"
import { Unavailable } from "../src/domain/errors"
import { approvalId, runId, tenantId } from "../src/domain/ids"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

async function setup() {
  const { store } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  // A real Temporal with a namespace of its own, and the sample runs going in it.
  const { controller, probe } = await freshTemporal()
  await openSampleRuns(controller)
  const app = createApp({ store, auth: devAuth, devAuth, controller, ingestToken: "ingest" })
  const as = (userId: string) => ({
    authorization: `Bearer ${devAuth.issue(userId, Date.now())}`,
    "content-type": "application/json"
  })
  return { app, store, controller, probe, as }
}
let t: Awaited<ReturnType<typeof setup>>
beforeEach(async () => {
  t = await setup()
})

describe("authentication", () => {
  it("rejects anonymous and forged tokens", async () => {
    expect((await t.app.request("/api/runs")).status).toBe(401)
    expect((await t.app.request("/api/runs", { headers: { authorization: "Bearer a.b" } })).status).toBe(401)
  })
})

describe("untrusted input is decoded", () => {
  it("refuses a status filter that is not an approval status", async () => {
    expect((await t.app.request("/api/approvals?status=bogus", { headers: t.as("alice") })).status).toBe(400)
    expect((await t.app.request("/api/approvals?status=pending", { headers: t.as("alice") })).status).toBe(200)
  })

  it("dev login: a malformed body is a 400, an unknown user a 401, a known user a token", async () => {
    const login = (body: string) => t.app.request("/auth/dev-login", { method: "POST", body })
    expect((await login(JSON.stringify({ userId: 7 }))).status).toBe(400)
    expect((await login("not json")).status).toBe(400)
    expect((await login(JSON.stringify({ userId: "nobody" }))).status).toBe(401)
    expect((await login(JSON.stringify({ userId: "alice" }))).status).toBe(200)
  })
})

describe("approver", () => {
  it("no longer sees a pending approval once its run has ended", async () => {
    const pending = async () =>
      (await (await t.app.request("/api/approvals?status=pending", { headers: t.as("alice") })).json()).length
    expect(await pending()).toBe(1)
    const run = (await Effect.runPromise(t.store.getRun(runId("run-1"))))!
    await Effect.runPromise(t.store.upsertRun({ ...run, status: "cancelled" }))
    expect(await pending()).toBe(0)
  })

  it("sees pending approvals and approves; the decision reaches the run", async () => {
    const list = await t.app.request("/api/approvals?status=pending", { headers: t.as("alice") })
    expect((await list.json()).length).toBe(1)
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("alice"),
      body: JSON.stringify({ approved: true, reason: "ok" })
    })
    expect(res.status).toBe(200)
    expect(await t.probe.signals(runId("run-1"), "approval")).toEqual([{
      approvalId: "appr-1",
      approved: true,
      approver: "alice",
      tenant: "acme"
    }])
    const again = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("alice"),
      body: JSON.stringify({ approved: true })
    })
    expect(again.status).toBe(409)
  })

  it("keeps a decision Temporal could not be told, and sends it once it can", async () => {
    const delivered = t.controller.deliverApproval
    t.controller.deliverApproval = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("alice"),
      body: JSON.stringify({ approved: true })
    })
    // The decision stands: it is recorded, and the person is not asked to make it again.
    expect(res.status).toBe(200)
    await t.app.sweep()
    expect(await t.probe.signals(runId("run-1"), "approval")).toEqual([])
    t.controller.deliverApproval = delivered
    await t.app.sweep()
    await t.app.sweep()
    expect(await t.probe.signals(runId("run-1"), "approval")).toEqual([
      { approvalId: "appr-1", approved: true, approver: "alice", tenant: "acme" }
    ])
  })

  it("says so when the run has already ended, and stops sending", async () => {
    let sent = 0
    t.controller.deliverApproval = () =>
      Effect.suspend(() => {
        sent++
        return Effect.fail(new Unavailable({ cause: "workflow not found" }))
      })
    t.controller.isOpen = () => Effect.succeed(false)
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("alice"),
      body: JSON.stringify({ approved: true })
    })
    expect(res.status).toBe(409)
    expect((await res.json() as { error: string }).error).toBe("the run has already ended, so nothing was done")
    const steps = (await Effect.runPromise(t.store.listAudit(runId("run-1")))).map((e) => e.step)
    expect(steps).toEqual(expect.arrayContaining(["approval.decided", "approval.undelivered"]))
    await t.app.sweep()
    expect(sent).toBe(1)
  })

  it("cannot kill runs or read settings-write", async () => {
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("alice") })).status).toBe(403)
    expect(
      (await t.app.request("/api/settings", {
        method: "PUT",
        headers: t.as("alice"),
        body: JSON.stringify({ separationOfDuties: false })
      })).status
    ).toBe(403)
  })
})

describe("a run whose workflow ended without saying how", () => {
  it("is closed by the reconciliation, for a person to look at", async () => {
    await t.app.reconcileRuns()
    expect((await Effect.runPromise(t.store.getRun(runId("run-1"))))?.status).toBe("waiting_approval")
    await t.probe.close(runId("run-1")) // its workflow is over, and said nothing
    await t.app.reconcileRuns()
    await t.app.reconcileRuns()
    expect(await Effect.runPromise(t.store.getRun(runId("run-1")))).toMatchObject({
      status: "failed",
      outcome: "escalated"
    })
    const lost = (await Effect.runPromise(t.store.listAudit(runId("run-1")))).filter((e) => e.step === "run.lost")
    expect(lost).toHaveLength(1)
  })

  it("is left alone while Temporal cannot be asked", async () => {
    t.controller.isOpen = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    await t.app.reconcileRuns()
    expect((await Effect.runPromise(t.store.getRun(runId("run-1"))))?.status).toBe("waiting_approval")
  })
})

describe("separation of duties is a tenant setting", () => {
  it("blocks a requester from approving their own request when on (default)", async () => {
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("dave"),
      body: JSON.stringify({ approved: true })
    })
    expect(res.status).toBe(403)
    expect(await t.probe.signals(runId("run-1"), "approval")).toHaveLength(0)
  })

  it("allows it when the tenant admin turns it off", async () => {
    const put = await t.app.request("/api/settings", {
      method: "PUT",
      headers: t.as("carol"),
      body: JSON.stringify({ separationOfDuties: false })
    })
    expect(put.status).toBe(200)
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("dave"),
      body: JSON.stringify({ approved: true })
    })
    expect(res.status).toBe(200)
  })
})

describe("the amount cap is a tenant setting", () => {
  const put = (user: string, body: unknown) =>
    t.app.request("/api/settings", { method: "PUT", headers: t.as(user), body: JSON.stringify(body) })
  const settings = async () => (await t.app.request("/api/settings", { headers: t.as("carol") })).json()
  const viaApp: typeof fetch = async (input, init) =>
    t.app.request((input instanceof Request ? input.url : String(input)).replace("http://api", ""), init)
  const capFor = (token: string, tenant = "acme") =>
    Effect.runPromise(
      Effect.gen(function*() {
        return yield* (yield* Limits).amountCap(tenant)
      }).pipe(
        Effect.provide(controlApiLimits("http://api", token, viaApp)),
        Effect.match({ onFailure: (e) => e._tag, onSuccess: (l) => l.capped ? l.cap : "uncapped" })
      )
    )

  it("keeps both changes of two administrators at once", async () => {
    for (let cap = 100; cap < 105; cap++) {
      const both = await Promise.all([put("carol", { amountCap: cap }), put("carol", { amountCapped: cap % 2 === 0 })])
      expect(both.map((r) => r.status)).toEqual([200, 200])
      expect(await settings()).toMatchObject({ amountCap: cap, amountCapped: cap % 2 === 0 })
    }
  })

  it("is 1000 until a tenant admin sets it, and workers read it with the ingest token", async () => {
    expect(await settings()).toEqual({ tenant: "acme", separationOfDuties: true, amountCapped: true, amountCap: 1000 })
    expect(await capFor("ingest")).toBe(1000)
    expect((await put("carol", { amountCap: 250 })).status).toBe(200)
    // Setting the cap leaves separation of duties as it was.
    expect(await settings()).toEqual({ tenant: "acme", separationOfDuties: true, amountCapped: true, amountCap: 250 })
    expect(await capFor("ingest")).toBe(250)
    const audit = await Effect.runPromise(t.store.listAudit(runId("-")))
    expect(audit.map((a) => a.outcome)).toContain("amountCap 1000 -> 250 by carol")
  })

  it("can be turned off by a tenant admin, keeping the number for when it is turned back on", async () => {
    expect((await put("carol", { amountCap: 250 })).status).toBe(200)
    expect((await put("alice", { amountCapped: false })).status).toBe(403)
    expect((await put("carol", { amountCapped: "no" })).status).toBe(400)
    expect((await put("carol", { amountCapped: false })).status).toBe(200)
    expect(await settings()).toMatchObject({ amountCapped: false, amountCap: 250 })
    expect(await capFor("ingest")).toBe("uncapped")
    expect((await put("carol", { amountCapped: true })).status).toBe(200)
    expect(await capFor("ingest")).toBe(250)
    const audit = (await Effect.runPromise(t.store.listAudit(runId("-")))).map((a) => a.outcome)
    expect(audit).toContain("amountCapped=false by carol")
    expect(audit).toContain("amountCapped=true by carol")
  })

  it("is refused unless whole and not negative, and only a tenant admin may change it", async () => {
    for (const amountCap of [-1, 1.5, "500", null, Number.MAX_SAFE_INTEGER + 2]) {
      expect((await put("carol", { amountCap })).status).toBe(400)
    }
    expect((await put("carol", {})).status).toBe(400)
    expect((await put("alice", { amountCap: 5000 })).status).toBe(403)
    expect((await put("bob", { amountCap: 5000 })).status).toBe(403)
    expect((await settings()).amountCap).toBe(1000)
    // A cap of 0 is a valid choice: no call that moves money at all.
    expect((await put("carol", { amountCap: 0 })).status).toBe(200)
    expect(await capFor("ingest")).toBe(0)
  })

  it("cannot be read without the ingest token, and a worker that cannot read it is told policy is unavailable", async () => {
    expect((await t.app.request("/internal/limits?tenant=acme")).status).toBe(403)
    expect((await t.app.request("/internal/limits?tenant=", { headers: { "x-ingest-token": "ingest" } })).status)
      .toBe(400)
    expect(await capFor("wrong")).toBe("PolicyUnavailable")
    expect(await capFor("ingest", "")).toBe("PolicyUnavailable")
  })
})

describe("operator", () => {
  it("lists runs, inspects the timeline and kills a run", async () => {
    const runs = await (await t.app.request("/api/runs", { headers: t.as("bob") })).json()
    expect(runs.length).toBe(2)
    const detail = await (await t.app.request("/api/runs/run-1", { headers: t.as("bob") })).json()
    expect(detail.audit.map((a: { step: string }) => a.step)).toContain("approval.requested")
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("bob") })).status).toBe(200)
    expect(await t.probe.signals(runId("run-1"), "kill")).toHaveLength(1)
  })

  it("is told that a run has ended, instead of a failure, and no kill is recorded", async () => {
    const kill = async (id: string) => {
      const res = await t.app.request(`/api/runs/${id}/kill`, { method: "POST", headers: t.as("bob") })
      const kills = (await Effect.runPromise(t.store.listAudit(runId(id)))).filter((a) => a.step === "kill")
      return [res.status, (await res.json()).error, kills.length]
    }
    // One whose last report has not arrived, and one that has said it ended.
    for (const id of ["run-1", "run-2"]) {
      await t.probe.close(runId(id))
      expect(await kill(id)).toEqual([409, "this run has ended", 0])
    }
  })

  it("stops a workflow that is still going, whatever the run's record says", async () => {
    // As one reset in Temporal, or closed here as lost.
    expect((await Effect.runPromise(t.store.getRun(runId("run-2"))))?.status).toBe("succeeded")
    expect((await t.app.request("/api/runs/run-2/kill", { method: "POST", headers: t.as("bob") })).status).toBe(200)
    expect(await t.probe.signals(runId("run-2"), "kill")).toHaveLength(1)
  })

  it("is on record as having asked, also when the answer to the kill is lost and the run ends of it", async () => {
    const { kill } = t.controller
    t.controller.kill = (id, tenant) =>
      kill(id, tenant).pipe(
        Effect.andThen(Effect.promise(() => t.probe.close(id))),
        Effect.andThen(Effect.fail(new Unavailable({ cause: "the connection was lost" })))
      )
    const res = await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("bob") })
    expect([res.status, (await res.json()).error]).toEqual([409, "this run has ended"])
    expect((await Effect.runPromise(t.store.listAudit(runId("run-1")))).at(-1)).toMatchObject({
      step: "kill",
      outcome: "requested by bob"
    })
  })

  it("is told of a failure when Temporal cannot be reached: the run may still be going", async () => {
    t.controller.kill = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("bob") })).status).toBe(503)
    t.controller.isOpen = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("bob") })).status).toBe(503)
  })

  describe("pages of runs", () => {
    const add = (id: string, requester: string, minute: number, status: Run["status"] = "succeeded") =>
      Effect.runPromise(t.store.upsertRun({
        id: runId(id),
        tenant: tenantId("acme"),
        agentId: "refund-agent",
        status,
        // Far ahead: newer than the sample runs, which start as the test does.
        startedAt: new Date(Date.UTC(2100, 0, 1, 0, minute)).toISOString(),
        requester,
        summary: {}
      }))
    const list = async (who: string, query: string) => {
      const res = await t.app.request(`/api/runs${query}`, { headers: t.as(who) })
      return { status: res.status, body: await res.json() as Array<{ id: string; startedAt: string }> }
    }
    const cursor = (r: { id: string; startedAt: string }) => `before=${encodeURIComponent(`${r.startedAt}|${r.id}`)}`

    it("holds the newest runs, a page at a time, each run once", async () => {
      for (let i = 0; i < 7; i++) await add(`p-${i}`, "dave", i)
      const first = await list("bob", "?limit=3")
      expect(first.body.map((r) => r.id)).toEqual(["p-6", "p-5", "p-4"])
      const second = await list("bob", `?limit=3&${cursor(first.body.at(-1)!)}`)
      expect(second.body.map((r) => r.id)).toEqual(["p-3", "p-2", "p-1"])
      const rest = await list("bob", `?limit=3&${cursor(second.body.at(-1)!)}`)
      expect(rest.body.map((r) => r.id).slice(0, 1)).toEqual(["p-0"])
      expect((await list("bob", "")).body.length).toBe(9)
    })

    it("fills a page with what this person may read, however many other runs lie between", async () => {
      // Mia reads only the runs she started.
      await add("m-1", "mia", 1)
      await add("m-2", "mia", 2)
      await add("m-3", "mia", 3)
      for (let i = 10; i < 30; i++) await add(`o-${i}`, "dave", i)
      const first = await list("mia", "?limit=2")
      expect(first.body.map((r) => r.id)).toEqual(["m-3", "m-2"])
      const second = await list("mia", `?limit=2&${cursor(first.body.at(-1)!)}`)
      expect(second.body.map((r) => r.id)).toEqual(["m-1"])
    })

    it("lists every run still going whatever its age, only of this person's tenant and reading", async () => {
      await add("old-going", "mia", 0, "waiting_approval")
      for (let i = 1; i < 300; i++) await add(`n-${i}`, "dave", i)
      const page = await list("bob", "")
      expect(page.body.some((r) => r.id === "old-going")).toBe(false)
      const open = await list("bob", "?open=yes")
      expect(open.body.map((r) => r.id)).toContain("old-going")
      expect(open.body.every((r) => r.id === "old-going" || r.id === "run-1")).toBe(true)
      expect((await list("mia", "?open=yes")).body.map((r) => r.id)).toEqual(["old-going"])
      expect((await list("zed", "?open=yes")).body).toEqual([])
    })

    it("refuses a limit or a cursor that is not one", async () => {
      for (const query of [
        "?limit=0",
        "?limit=1001",
        "?limit=ten",
        "?limit=2.5",
        "?limit=-1",
        "?before=nonsense",
        "?before=|x",
        "?before=2027-01-01T00:00:00Z|"
      ]) {
        expect((await list("bob", query)).status, query).toBe(400)
      }
    })
  })

  it("cannot decide approvals", async () => {
    const res = await t.app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: t.as("bob"),
      body: JSON.stringify({ approved: true })
    })
    expect(res.status).toBe(403)
  })
})

describe("tenant admin", () => {
  it("reads agents and settings, writes settings", async () => {
    expect((await t.app.request("/api/agents", { headers: t.as("carol") })).status).toBe(200)
    expect((await t.app.request("/api/settings", { headers: t.as("carol") })).status).toBe(200)
  })
})

describe("tenant isolation", () => {
  it("another tenant sees nothing and gets 404 for ids", async () => {
    expect(await (await t.app.request("/api/runs", { headers: t.as("zed") })).json()).toEqual([])
    expect((await t.app.request("/api/runs/run-1", { headers: t.as("zed") })).status).toBe(404)
    expect(
      (await t.app.request("/api/approvals/appr-1/decision", {
        method: "POST",
        headers: t.as("zed"),
        body: JSON.stringify({ approved: true })
      })).status
    ).toBe(404)
  })
})

describe("internal ingest", () => {
  it("requires the ingest token", async () => {
    expect((await t.app.request("/internal/audit", { method: "POST", body: "{}" })).status).toBe(403)
    const ok = await t.app.request("/internal/audit", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({ runId: "run-1", ts: "2026-12-12T00:00:00Z", step: "x", outcome: "y" })
    })
    expect(ok.status).toBe(200)
  })
  it("rejects a token of the wrong length, a near miss and a missing one without throwing", async () => {
    for (const token of ["", "i", "ingestx", "inges", "a-very-long-token-that-is-not-the-secret-at-all"]) {
      const res = await t.app.request("/internal/audit", {
        method: "POST",
        headers: { "x-ingest-token": token },
        body: "{}"
      })
      expect(res.status).toBe(403)
    }
  })
})

describe("a request's body", () => {
  /** A body that never ends, sent a piece at a time, and how much of it was taken. */
  const endless = () => {
    const piece = new Uint8Array(64 * 1024)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull: (c) => {
        sent += piece.length
        if (sent > 64 * 1024 * 1024) c.close() // so that a route without a limit fails the test instead of hanging it
        else c.enqueue(piece)
      }
    })
    return { body, sent: () => sent }
  }
  const send = (method: string, path: string, body: BodyInit, headers: Record<string, string> = {}) =>
    t.app.request(path, { method, body, headers, duplex: "half" } as RequestInit)

  it("is read only so far on every route a person calls, before who they are is known", async () => {
    const routes = t.app.routes.filter((r) => r.path.startsWith("/api/") && /^(POST|PUT|DELETE)$/.test(r.method))
    expect(routes.length).toBeGreaterThan(20)
    for (const { method, path } of [...routes, { method: "POST", path: "/auth/dev-login" }]) {
      const large = ["/api/integrations", "/api/integrations/preview", "/api/packs"].includes(path) ||
        (method === "PUT" && path === "/api/integrations/:id")
      const { body, sent } = endless()
      const res = await send(method, path.replaceAll(/:\w+/g, "x"), body)
      expect(res.status, `${method} ${path}`).toBe(413)
      expect(sent(), `${method} ${path}`).toBeLessThan(large ? 2 * 1024 * 1024 : 512 * 1024)
    }
  })

  it("is not read at all from a service without its credential, and has a limit with it", async () => {
    for (const [path, header] of [["/internal/events", "x-ingest-token"], ["/installer/hosts", "x-installer-token"]]) {
      const stranger = endless()
      expect((await send("POST", path!, stranger.body, { [header!]: "guess" })).status, path).toBe(403)
      expect(stranger.sent(), path).toBeLessThan(512 * 1024)
    }
    const { body, sent } = endless()
    expect((await send("POST", "/internal/events", body, { "x-ingest-token": "ingest" })).status).toBe(413)
    expect(sent()).toBeLessThan(20 * 1024 * 1024)
  })

  it("may be as large as a step's record is", async () => {
    const body = JSON.stringify({ filler: "x".repeat(4 * 1024 * 1024) })
    expect((await send("POST", "/internal/events", body, { "x-ingest-token": "ingest" })).status).toBe(400)
  })
})

describe("dev tokens and the Effect clock", () => {
  it("a token is valid until its expiry on the Effect clock, then rejected", async () => {
    const { TestClock } = await import("effect/testing")
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const token = devAuth.issue("alice", 1_000_000, 60_000)!
    const at = (ms: number) => Effect.runPromise(Effect.result(
      Effect.provide(
        Effect.flatMap(TestClock.setTime(ms), () => devAuth.authenticate(`Bearer ${token}`)),
        TestClock.layer()
      )
    ))
    expect((await at(1_030_000))._tag).toBe("Success")
    expect((await at(1_060_001))._tag).toBe("Failure")
  })
})

const isAllowed = (...a: Parameters<typeof isAllowedEffect>) =>
  Effect.runPromise(isAllowedEffect(...a).pipe(Effect.provide(CedarLive)))

describe("cedar evaluation itself (errors would hide behind fail-closed 403s)", () => {
  const dave = demoUsers.find((u) => u.id === "dave")!
  const res = { type: "Approval" as const, id: "a", tenant: "acme", requester: "dave", amount: 1 }
  it("forbids self-approval only when separation of duties is on", async () => {
    expect(await isAllowed(dave, "approvals/decide", res, { separation_of_duties: true })).toBe(false)
    expect(await isAllowed(dave, "approvals/decide", res, { separation_of_duties: false })).toBe(true)
  })
  it("lets a different approver decide in both modes", async () => {
    const alice = demoUsers.find((u) => u.id === "alice")!
    expect(await isAllowed(alice, "approvals/decide", res, { separation_of_duties: true })).toBe(true)
  })
})

describe("reporters (how runs reach the console)", () => {
  const record = {
    id: "appr-x",
    runId: "run-x",
    tenant: "acme",
    requester: "dave",
    agentId: "refund-agent",
    tool: "payments.refund",
    toolDescription: "Refund",
    amount: 50,
    summary: { orderId: "o1", amount: 50 }
  }

  it("store reporter writes runs, audit and approvals, and ignores a repeated approval after a decision", async () => {
    const r = (f: (r: typeof Reporter.Service) => Effect.Effect<void, unknown>) =>
      Effect.runPromise(Effect.flatMap(Reporter, f).pipe(Effect.provide(storeReporterLayer(t.store))))
    await r((x) =>
      x.run({
        runId: record.runId,
        tenant: record.tenant,
        agentId: record.agentId,
        requester: record.requester,
        status: "waiting_approval",
        startedAt: new Date().toISOString(),
        summary: {}
      })
    )
    await r((x) => x.approval(record))
    await t.app.request("/api/approvals/appr-x/decision", {
      method: "POST",
      headers: t.as("alice"),
      body: JSON.stringify({ approved: false })
    })
    await r((x) => x.approval(record)) // activity retry
    expect((await Effect.runPromise(t.store.getApproval(approvalId("appr-x"))))?.status).toBe("rejected")
  })

  it("http reporter gives up on a control API that does not answer", async () => {
    const hung = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal!.reason)))
    const r = httpReporter("http://api", "ingest", hung, 20)
    await expect(r.audit({ runId: "run-h", step: "x", outcome: "y" })).rejects.toThrow()
  })

  it("http reporter goes through the internal endpoints with the token", async () => {
    const viaApp = (url: string, init: RequestInit) => t.app.request(url.replace("http://api", ""), init)
    const r = httpReporter("http://api", "ingest", viaApp)
    await r.run({
      runId: "run-h",
      tenant: "acme",
      agentId: "refund-agent",
      requester: "dave",
      status: "running",
      startedAt: new Date().toISOString(),
      summary: {}
    })
    await r.audit({ runId: "run-h", step: "x", outcome: "y" })
    await r.approval({ ...record, id: "appr-run-h-1", runId: "run-h" })
    expect((await Effect.runPromise(t.store.getRun(runId("run-h"))))?.status).toBe("running")
    expect(
      (await Effect.runPromise(t.store.listApprovals(tenantId("acme"), "pending"))).some((a) => a.id === "appr-run-h-1")
    )
      .toBe(
        true
      )
    const bad = httpReporter("http://api", "wrong", viaApp)
    await expect(bad.audit({ runId: "run-h", step: "x", outcome: "y" })).rejects.toThrow(/403/)
  })
})

describe("concurrent decisions", () => {
  it("lets exactly one of two racing approvers decide", async () => {
    await Effect.runPromise(
      t.store.putSettings({ tenant: tenantId("acme"), separationOfDuties: false, amountCapped: true, amountCap: 1000 })
    ) // dave is the requester
    const post = (u: string) =>
      t.app.request("/api/approvals/appr-1/decision", {
        method: "POST",
        headers: t.as(u),
        body: JSON.stringify({ approved: true })
      })
    const [a, b] = await Promise.all([post("alice"), post("dave")])
    expect([a.status, b.status].sort()).toEqual([200, 409])
    expect(await t.probe.signals(runId("run-1"), "approval")).toHaveLength(1)
  })
})

describe("telemetry", () => {
  it("exports an http.request span for each API call when an OTLP endpoint is configured", async () => {
    const received: string[] = []
    const collector = createServer((req, res) => {
      let body = ""
      req.on("data", (c) => {
        body += c
      })
      req.on("end", () => {
        received.push(body)
        res.setHeader("content-type", "application/json")
        res.end("{}")
      })
    })
    await new Promise<void>((r) => collector.listen(0, "127.0.0.1", r))
    const url = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`
    const env = ConfigProvider.fromUnknown({ OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_TRACES_EXPORTER: "otlp" })
    const { store } = await freshStore()
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const app = createApp({
      store,
      auth: devAuth,
      devAuth,
      controller: (await freshTemporal()).controller,
      telemetry: TelemetryLive("test-api").pipe(Layer.provide(ConfigProvider.layer(env)))
    })
    await app.request("/api/runs", { headers: { authorization: `Bearer ${devAuth.issue("alice", Date.now())}` } })
    await app.dispose() // flushes buffered spans
    collector.closeAllConnections()
    collector.close()
    expect(received.join("")).toContain("http.request")
  })
})

describe("agent registration by workers", () => {
  const registration = {
    tenant: "acme",
    id: "new-agent",
    name: "New agent",
    description: "Registered by a worker",
    riskTier: "standard",
    specHash: "sha256:abc",
    tools: [{
      name: "orders.get",
      description: "Read an order",
      sideEffect: "read" as const,
      classification: "internal",
      capability: "orders.read"
    }],
    limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
  }
  const setup = async () => {
    const { store } = await freshStore()
    const devAuth = new DevAuthenticator("s", demoUsers)
    const app = createApp({
      store,
      auth: devAuth,
      devAuth,
      controller: (await freshTemporal()).controller,
      ingestToken: "ingest"
    })
    const viaApp = (url: string, init: RequestInit) => app.request(url.replace("http://api", ""), init)
    const agents = () => Effect.runPromise(store.listAgents(tenantId("acme")))
    return { store, viaApp, agents }
  }

  it("stores the agent once, however often the worker repeats it", async () => {
    const { store, viaApp, agents } = await setup()
    await postAgentRegistration("http://api", "ingest", registration, viaApp)
    await postAgentRegistration("http://api", "ingest", registration, viaApp)
    expect(await agents()).toMatchObject([{ id: "new-agent", capabilities: ["orders.read"] }])
    expect((await Effect.runPromise(store.listAudit(runId("-")))).filter((a) => a.step === "agent.registered"))
      .toHaveLength(1)
  })

  it("refuses a wrong token and a malformed body", async () => {
    const { viaApp, agents } = await setup()
    await expect(postAgentRegistration("http://api", "wrong", registration, viaApp)).rejects.toThrow(/403/)
    const bad = { ...registration, limits: { maxSteps: 0, approvalTimeoutMs: 1000 } }
    await expect(postAgentRegistration("http://api", "ingest", bad, viaApp)).rejects.toThrow(/400/)
    expect(await agents()).toEqual([])
  })
})
