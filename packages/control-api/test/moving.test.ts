import { a2aClient } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import { serve } from "@hono/node-server"
import { Effect } from "effect"
import { createHmac } from "node:crypto"
import { getEventListeners } from "node:events"
import { createServer, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, describe, expect, it } from "vitest"
import {
  createApp,
  createHookApp,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  type PluginCatalog,
  type Scopes
} from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { TenantMove } from "../src/domain/moves"
import type { Grant, JobView, Me } from "../src/domain/types"
import { pauseTenant } from "../src/service"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// What each door of an installation does for a tenant that is being moved to another one, or has been: people, webhooks,
// calling agents, workers, the installer and the schedules. Two installations, each with its own database and its own
// Temporal namespace, and real HTTP between them.

const acme = tenantId("acme")
const SECRET = "s3cret"
const base = { tenant: "acme", agentId: "stock", input: { question: "in stock?" }, manual: true }
const definitions = [
  { ...base, id: "nightly", name: "Nightly", schedule: { every: "1h", overlap: "skip" } },
  { ...base, id: "hourly", name: "Hourly", schedule: { every: "2h", overlap: "skip" } },
  {
    ...base,
    id: "stock-hook",
    name: "Stock hook",
    push: {
      eventType: "stock.low",
      secret: "stock-hook",
      input: { sku: "string" },
      ratePerMinute: 100,
      maxConcurrent: 5
    }
  },
  {
    ...base,
    id: "stock-check",
    name: "Check stock",
    description: "Says what is in stock",
    a2a: { clients: ["ordering"], input: { sku: "string" }, ratePerMinute: 100, maxConcurrent: 5 }
  }
]
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: {
    acme: { teams: [], secrets: [], a2aClients: { ordering: "a2a-ordering" } },
    globex: { teams: [], secrets: [] }
  }
}
const plugin = {
  id: "kb",
  title: "Knowledge base",
  publisher: "p",
  description: "d",
  license: "MIT",
  version: "1.0.0",
  image: "example/kb@sha256:abc",
  source: "manual",
  hash: "sha256:reviewed",
  assessment: [],
  secrets: [],
  tools: [{
    name: "orders.get",
    description: "d",
    sideEffect: "read" as const,
    classification: "public",
    capability: "kb.read",
    parameters: {}
  }]
}
const plugins: PluginCatalog = {
  list: () => [plugin],
  content: () => ({ entry: plugin }) as never,
  call: () => Effect.succeed({})
}

const servers: Array<{ close: () => void }> = []
afterAll(() => servers.forEach((s) => s.close()))

const installation = async () => {
  const { store } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const jobs = await Promise.all(definitions.map((j) => Effect.runPromise(decodeJob(j))))
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    jobs,
    scopes,
    plugins,
    ingestToken: "ingest",
    installerToken: "installer"
  })
  const hooks = createHookApp({
    jobs,
    store: app.store,
    controller,
    secrets: staticSecrets({ "stock-hook": [SECRET], "a2a-ordering": ["ordering-token"] }),
    scopes,
    run: app.run,
    health: app.health,
    a2a: { api: app.runApi }
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const register = (id = "stock") =>
    app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({
        tenant: "acme",
        id,
        name: "Stock",
        description: "Stock",
        riskTier: "standard",
        specHash: "sha256:stock",
        tools: [],
        limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
      })
    })
  const installer = (path: string, body?: unknown) =>
    app.request(`/installer${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-installer-token": "installer", "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const admit = async () => {
    expect((await register()).status).toBe(200)
    for (const { id, release } of await (await call("GET", "/api/jobs", "mia")).json() as JobView[]) {
      const res = await call("POST", `/api/jobs/${id}/admit`, "mia", {
        release,
        view: [],
        edit: ["manager"],
        run: ["operator", "manager"]
      })
      expect(res.status).toBe(200)
    }
  }
  /** Puts the tenant in a state, as the command does. */
  const stands = async (state: TenantMove["state"], more: Partial<TenantMove> = {}) => {
    const now = await Effect.runPromise(store.getMove(acme))
    const move: TenantMove = { tenant: acme, state, since: "2026-12-25T10:00:00.000Z", ...more }
    expect(await Effect.runPromise(store.setMove(now?.state, move))).toBe(true)
  }
  const event = (id: string, secret = SECRET) => {
    const body = JSON.stringify({
      specversion: "1.0",
      id,
      source: "https://stock.example.com",
      type: "stock.low",
      data: { sku: "A-1" }
    })
    const ts = String(Math.floor(Date.now() / 1000))
    return hooks.request("/hooks/stock-hook", {
      method: "POST",
      body,
      headers: {
        "content-type": "application/cloudevents+json",
        "x-timestamp": ts,
        "x-signature-256": `sha256=${createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex")}`
      }
    })
  }
  const fetchImpl =
    (async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
      hooks.request(new Request(input, init))) as typeof fetch
  const agent = (token = "ordering-token") =>
    a2aClient({ cardUrl: "http://old.test/a2a/stock-check/.well-known/agent-card.json", token, fetchImpl })
  /** Its address for webhooks and calling agents, over real HTTP. */
  const listen = () =>
    new Promise<string>((resolve) => {
      const server = serve(
        { fetch: hooks.fetch, port: 0, hostname: "127.0.0.1" },
        (at) => resolve(`http://127.0.0.1:${at.port}`)
      )
      servers.push(server)
    })
  return { store, controller, probe, app, hooks, call, register, installer, admit, stands, event, agent, listen }
}

const asked = { messageId: "m-1", data: { sku: "A-1" }, metadata: {} }

describe("a tenant that is being moved away", () => {
  it("starts and changes nothing, says why, and is still read", async () => {
    const t = await installation()
    await t.admit()
    await t.stands("paused")
    // Every route there is that is not a read, so that one added later is asked too.
    const routes = [
      ...new Set(
        t.app.routes.filter((r) => /^\/api\/./.test(r.path) && !["GET", "ALL"].includes(r.method))
          .map((r) => `${r.method} ${r.path}`)
      )
    ]
    expect(routes.length).toBeGreaterThan(25)
    const through: string[] = []
    for (const route of routes) {
      const [method, path] = route.split(" ") as [string, string]
      const res = await t.call(method, path.replace(/:\w+/g, "nightly"), "carol", method === "DELETE" ? undefined : {})
      const said = await res.text()
      if (res.status !== 409) through.push(route)
      else expect(said).toContain("this organization is being moved: nothing can be started or changed here")
    }
    // What a run under way may still need of a person.
    expect(through.sort()).toEqual([
      "POST /api/approvals/:id/decision",
      "POST /api/runs/:id/end",
      "POST /api/runs/:id/kill",
      "POST /api/runs/:id/messages"
    ])
    expect((await t.call("GET", "/api/jobs", "mia")).status).toBe(200)
    expect((await t.call("GET", "/api/runs", "mia")).status).toBe(200)
    expect((await (await t.call("GET", "/api/me", "mia")).json() as Me).move).toEqual({
      state: "paused",
      since: "2026-12-25T10:00:00.000Z"
    })
    // Another tenant notices nothing.
    expect((await (await t.call("GET", "/api/me", "zed")).json() as Me).move).toBeUndefined()
    expect((await t.call("PUT", "/api/settings", "zed", { amountCap: 500 })).status).toBe(200)
  })

  it("lets what is under way be decided and stopped", async () => {
    const t = await installation()
    await openSampleRuns(t.controller)
    await t.stands("paused")
    const pending = (await Effect.runPromise(t.store.listApprovals(acme))).find((a) => a.status === "pending")!
    const decided = await t.call("POST", `/api/approvals/${pending.id}/decision`, "alice", {
      approved: true
    })
    expect(decided.status, await decided.clone().text()).toBe(200)
    const going = (await Effect.runPromise(t.store.listUnendedRuns(acme)))[0]!
    expect((await t.call("POST", `/api/runs/${going.id}/kill`, "bob")).status).toBe(200)
  })

  it("takes no event and no new task, and asks the caller to come back", async () => {
    const t = await installation()
    await t.admit()
    const client = await t.agent()
    const before = await client.send(asked)
    await t.stands("paused")
    const refused = await t.event("evt-1")
    expect([refused.status, refused.headers.get("retry-after")]).toEqual([503, "60"])
    await expect(client.send({ ...asked, messageId: "m-2" })).rejects.toThrow("try again later")
    // The task it is on can still be followed, and asked for again.
    expect((await client.get(before.id)).id).toBe(before.id)
    expect((await client.send(asked)).id).toBe(before.id)
    expect(await t.probe.started()).toHaveLength(1)
  })

  it("has no schedules meanwhile, and the ones it had when it stays after all", async () => {
    const t = await installation()
    await t.admit()
    expect((await t.call("POST", "/api/jobs/hourly/pause", "mia", { paused: true })).status).toBe(200)
    await t.stands("paused", { schedules: { nightly: false, hourly: true } })
    await t.app.ready()
    expect(await t.probe.schedules()).toEqual([])
    await t.stands("opening", { schedules: { nightly: false, hourly: true } })
    await t.app.ready()
    expect((await t.probe.schedules()).map((s) => [s.jobId, s.paused])).toEqual([["hourly", true], ["nightly", false]])
    // While its schedules are made it is at work to everyone.
    expect((await (await t.call("GET", "/api/me", "mia")).json() as Me).move).toBeUndefined()
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(200)
  })

  it.each([
    ["a person", 200, true],
    ["the move", 409, false]
  ])("loses no pause that waits while the tenant is paused: %s first", async (first, status, paused) => {
    const t = await installation()
    await t.admit()
    // Someone else holds the lock, as a check of the schedules does, and each of the two is waited for until it asks.
    let asked = () => {}
    const nextAsks = () => new Promise<void>((resolve) => (asked = resolve))
    const withLock = t.app.store.withLock
    let letGo = () => {}
    const gate = new Promise<void>((resolve) => (letGo = resolve))
    let held = () => {}
    const holds = new Promise<void>((resolve) => (held = resolve))
    const holder = Effect.runPromise(withLock("schedules", Effect.promise(() => (held(), gate))))
    await holds
    t.app.store.withLock = (key, effect) => {
      if (key === "schedules") asked()
      return withLock(key, effect)
    }
    const person = () => Promise.resolve(t.call("POST", "/api/jobs/nightly/pause", "mia", { paused: true }))
    const move = () => t.app.runApi(pauseTenant(acme))
    const both = async () => {
      let asks = nextAsks()
      const one = first === "a person" ? person() : move()
      await asks
      asks = nextAsks()
      const two = first === "a person" ? move() : person()
      // The one that came second is let be when it has asked too, or was answered without asking.
      await Promise.race([asks, two])
      return [one, two] as const
    }
    // Let go also after a failure, which is then seen as one and not as a test that hangs.
    const [one, two] = await both().finally(letGo)
    const [a, b] = await Promise.all([one, two, holder])
    expect(((first === "a person" ? a : b) as Response).status).toBe(status)
    await t.stands("opening", { schedules: (await Effect.runPromise(t.store.getMove(acme)))!.schedules })
    await t.app.ready()
    expect((await t.probe.schedules()).find((s) => s.jobId === "nightly")?.paused).toBe(paused)
  })
})

describe("a tenant that has arrived, and does not work yet", () => {
  it("is read, and nothing else: not even a decision", async () => {
    const t = await installation()
    await t.stands("arriving")
    const pending = (await Effect.runPromise(t.store.listApprovals(acme))).find((a) => a.status === "pending")!
    const res = await t.call("POST", `/api/approvals/${pending.id}/decision`, "alice", {
      approved: true
    })
    expect(res.status).toBe(409)
    expect((await t.event("evt-1")).status).toBe(503)
    expect((await t.call("GET", "/api/runs", "mia")).status).toBe(200)
  })

  it("has its workers registered, so that its jobs can be looked at", async () => {
    const t = await installation()
    await t.stands("arriving")
    expect(await (await t.register()).json()).toMatchObject({ current: true })
  })
})

describe("a tenant that has moved", () => {
  it("answers webhooks and calling agents from where it works now, as if they had called there", async () => {
    const [old, now] = await Promise.all([installation(), installation()])
    await now.admit()
    await old.stands("moved", { to: `${await now.listen()}/` })

    const first = await old.event("evt-1")
    expect(first.status, await first.clone().text()).toBe(202)
    const { runId: id } = await first.json() as { runId: string }
    expect((await now.probe.started()).map((r) => r.runId)).toEqual([id])
    // The other installation is the one that says who may call: a wrong signature is refused there.
    expect((await old.event("evt-2", "wrong")).status).toBe(401)

    const client = await old.agent()
    const task = await client.send(asked)
    expect((await client.get(task.id)).id).toBe(task.id)
    await expect(old.agent("wrong")).rejects.toThrow()
    expect(await now.probe.started()).toHaveLength(2)
    expect(await old.probe.started()).toEqual([])
  })

  it("asks the caller to come back when the other installation does not answer, or passes the call back", async () => {
    const [old, now] = await Promise.all([installation(), installation()])
    const nobody = createServer()
    await new Promise<void>((r) => nobody.listen(0, "127.0.0.1", r))
    const { port } = nobody.address() as AddressInfo
    await new Promise((r) => nobody.close(r))
    await old.stands("moved", { to: `http://127.0.0.1:${port}` })
    const away = await old.event("evt-1")
    expect([away.status, away.headers.get("retry-after")]).toEqual([503, "30"])

    await old.stands("moved", { to: await now.listen() })
    await now.stands("moved", { to: await old.listen() })
    expect((await old.event("evt-2")).status).toBe(503)
  })

  /** A tenant moved from one installation to another, and its card as the old one gives it. */
  const movedCard = async () => {
    const [old, now] = await Promise.all([installation(), installation()])
    await old.stands("moved", { to: await now.listen() })
    const path = "/a2a/stock-check/.well-known/agent-card.json"
    const headers = { authorization: "Bearer ordering-token" }
    const card = (init: RequestInit = {}) =>
      old.hooks.request(`http://old.test${path}`, { ...init, headers: { ...headers, ...init.headers } })
    return { card, there: () => now.hooks.request(path, { headers }) }
  }

  it("gives the card of a calling agent whole each time, as what it says is this side's to know", async () => {
    const { card, there } = await movedCard()
    // The tag of the card as the other side says it: it does not cover the address this side writes into it.
    const theirs = (await there()).headers.get("etag")!
    for (const held of [{}, { "if-none-match": theirs }] as Record<string, string>[]) {
      const res = await card({ headers: held })
      expect(res.status).toBe(200)
      expect(["cache-control", "vary", "etag"].map((h) => res.headers.get(h)))
        .toEqual(["private, max-age=60", "Authorization", null])
      expect(await res.text()).toContain("http://old.test/a2a/stock-check")
    }
  })

  it("answers HEAD on the card of a calling agent", async () => {
    const { card } = await movedCard()
    const res = await card({ method: "HEAD" })
    expect([res.status, await res.text()]).toEqual([200, ""])
  })

  /** An installation whose tenant has moved to a server of the test's, which answers each call as `answer` says. */
  const movedTo = async (answer: (path: string, res: ServerResponse) => void) => {
    const old = await installation()
    const paths: string[] = []
    const other = createServer((req, res) => {
      req.resume()
      paths.push(req.url!)
      answer(req.url!, res)
    })
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", r))
    servers.push({
      close: () => {
        other.closeAllConnections()
        other.close()
      }
    })
    await old.stands("moved", { to: `http://127.0.0.1:${(other.address() as AddressInfo).port}` })
    /** Resolves once that many calls have reached the other side. */
    const reached = (count: number) => expect.poll(() => paths.length, { timeout: 10_000 }).toBe(count)
    const listeners = () => getEventListeners(old.app.health.stopping, "abort").length
    const call = (init: RequestInit = {}) =>
      Promise.resolve(old.hooks.request("/a2a/stock-check", { method: "POST", body: "{}", ...init }))
    return { old, reached, listeners, call }
  }
  const later = (ms: number) => new Promise<"not in time">((r) => setTimeout(() => r("not in time"), ms))

  it("ends a passed-on A2A call when its caller goes away", async () => {
    let ended: () => void
    const closed = new Promise<"closed">((resolve) => (ended = () => resolve("closed")))
    const { old, reached } = await movedTo((_, res) => res.on("close", ended))
    const url = await old.listen()
    const gone = new AbortController()
    const answer = fetch(`${url}/a2a/stock-check`, { method: "POST", body: "{}", signal: gone.signal })
      .then(() => "answered", () => "gone")
    await reached(1)
    gone.abort()
    expect(await answer).toBe("gone")
    expect(await Promise.race([closed, later(10_000)])).toBe("closed")
  })

  it("gives a passed-on A2A call a few seconds when told to stop, then asks the caller to come back", async () => {
    // Only a webhook is answered, later than a calling agent would be given.
    const { old, reached, listeners, call } = await movedTo((path, res) => {
      if (path.startsWith("/hooks/")) setTimeout(() => res.writeHead(202).end("{}"), 7_000)
    })
    const before = listeners()
    const waiting = call()
    const event = old.event("evt-1")
    await reached(2)
    const stopped = Date.now()
    old.app.health.drain()
    const arrivedAfter = call()
    for (const answer of [waiting, arrivedAfter]) {
      const res = await Promise.race([answer, later(15_000)])
      if (res === "not in time") throw new Error(res)
      expect([res.status, res.headers.get("retry-after")]).toEqual([503, "30"])
    }
    expect(Date.now() - stopped).toBeGreaterThanOrEqual(4_500)
    // A webhook goes on as it did.
    expect((await event).status).toBe(202)
    expect(listeners()).toBeLessThanOrEqual(before)
  })

  it("still brings back a quick answer while stopping, and listens for a stop no longer than the call", async () => {
    const { old, reached, listeners, call } = await movedTo((_, res) => setTimeout(() => res.end("{}"), 500))
    const before = listeners()
    expect((await call()).status).toBe(200)
    expect(listeners()).toBe(before)
    const answer = call()
    await reached(2)
    old.app.health.drain()
    expect((await answer).status).toBe(200)
  })

  it("says where it is, and changes nothing here", async () => {
    const t = await installation()
    await t.stands("moved", { to: "https://acme.example.com" })
    expect((await (await t.call("GET", "/api/me", "mia")).json() as Me).move).toMatchObject({
      state: "moved",
      to: "https://acme.example.com"
    })
    const res = await t.call("PUT", "/api/settings", "carol", { amountCap: 5 })
    expect([res.status, await res.json()]).toEqual([409, {
      error: "this organization has moved to https://acme.example.com"
    }])
    // A worker still going here serves nobody, and adds nothing to what was left.
    expect(await (await t.register("late")).json()).toEqual({ current: false })
    expect((await Effect.runPromise(t.store.listAgents(acme))).map((a) => a.id)).not.toContain("late")
  })

  it("has its tool servers removed, and granted still, for when it comes back", async () => {
    const t = await installation()
    expect(
      (await t.call("POST", "/api/plugins/kb/grant", "carol", {
        entryHash: plugin.hash,
        tools: ["orders.get"],
        reason: "reviewed"
      })).status
    ).toBe(200)
    const grants = async () => await (await t.installer("/grants")).json() as Grant[]
    const [granted] = await grants()
    const kb = { tenant: "acme", serverId: "kb", revision: granted!.revision, phase: "ready", steps: [] }
    const report = (servers: unknown[]) => t.installer("/hosts", { host: "a", servers })
    const known = async () => (await Effect.runPromise(t.store.listToolHosts())).length
    expect((await report([kb])).status).toBe(200)
    expect(await known()).toBe(1)

    await t.stands("moved", { to: "https://acme.example.com" })
    expect((await grants()).map((g) => g.desired)).toEqual(["removed"])
    expect((await report([])).status).toBe(200)
    expect(await known()).toBe(0)
    expect(await Effect.runPromise(t.store.listGrants())).toMatchObject([{ desired: "installed", phase: "pending" }])

    // It comes back: installed again.
    await t.stands("opening")
    expect((await grants()).map((g) => g.desired)).toEqual(["installed"])
  })
})

describe("the runs of a tenant that Temporal has going", () => {
  it("are those on its queue whose workflow is open", async () => {
    const t = await installation()
    const start = (id: string, tenant: string) =>
      Effect.runPromise(
        t.controller.start(runId(id), { agentId: "a", tenant: tenantId(tenant), requester: "bob", input: {} })
      )
    await Promise.all([start("run-1", "acme"), start("run-2", "acme"), start("run-3", "globex")])
    const open = () => Effect.runPromise(t.controller.openRuns(acme))
    await expect.poll(async () => [...await open()].sort(), { timeout: 10_000 }).toEqual(["run-1", "run-2"])
    await t.probe.close(runId("run-1"))
    await expect.poll(open, { timeout: 10_000 }).toEqual(["run-2"])
  })
})
