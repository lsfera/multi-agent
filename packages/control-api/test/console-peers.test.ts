// Remote agents added in the console: who may, what is saved and what a worker is given of it, where a secret may go, and
// what a change does to an admission. Reading a card is a worker's work: here only what the API asks for it, and the
// worker's own test (apps/worker) has the rest.
import { type Peer, PeerSchema } from "@agent-platform/arc-a2a/peers"
import type { PeersView, ReadCard, ReadCardResult } from "@agent-platform/contracts"
import { PeersViewSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, type RunController, type Scopes } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { DefinitionsView, JobView } from "../src/domain/types"
import { peerVersion } from "../src/domain/versions"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

const inGit: Peer = {
  id: "stock",
  card: "https://stock.example.com/a2a/stock/.well-known/agent-card.json",
  skill: "stock",
  secret: "a2a-stock",
  description: "Says what is in stock",
  classification: "internal",
  capability: "stock.ask",
  timeoutSeconds: 60
}
/** In the catalog, and listed for no tenant here. */
const notOurs: Peer = { ...inGit, id: "elsewhere" }

const mine = {
  id: "forecast",
  card: "https://agents.example.com/forecast/.well-known/agent-card.json",
  skill: "forecast",
  description: "Forecasts demand",
  classification: "internal" as const,
  timeoutSeconds: 600,
  secret: "a2a-forecast"
}

const keys = { "a2a-stock": ["stock.example.com"], "a2a-forecast": ["agents.example.com"] }
const scopesWith = (apiKeys: Record<string, string[]>): Scopes => ({
  levels: ["organization", "tenant"],
  organization: {},
  tenants: {
    acme: { teams: [], secrets: [], peers: ["stock"], apiKeys },
    globex: { teams: [], secrets: [] }
  }
})

const agent = {
  id: "planner",
  name: "Planner",
  description: "Plans",
  riskTier: "standard",
  instructions: "Ask the forecaster.",
  tools: [],
  peers: ["forecast"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

const setup = async (
  { apiKeys = keys, git = [inGit, notOurs], answers, opened }: {
    apiKeys?: Record<string, string[]>
    git?: Peer[]
    /** What a worker of the tenant is taken to answer when asked to read a card. */
    answers?: ReadCardResult
    opened?: Awaited<ReturnType<typeof freshStore>>
  } = {}
) => {
  const { store } = opened ?? await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const asked: ReadCard[] = []
  const controller: RunController = {
    ...temporal.controller,
    readCard: (call) =>
      Effect.sync(() => {
        asked.push(call)
        return answers ?? { ok: false, reason: "unanswered" }
      })
  }
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    ingestToken: "ingest",
    scopes: scopesWith(apiKeys),
    peers: { list: () => git }
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const reason = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error]
  /** Decoded strictly: the answer has nothing the contract does not say. */
  const view = async (user = "carol"): Promise<PeersView> =>
    Schema.decodeUnknownSync(PeersViewSchema)(await (await call("GET", "/api/peers", user)).json(), {
      onExcessProperty: "error"
    })
  const definitions = async () => (await (await call("GET", "/api/definitions", "carol")).json()) as DefinitionsView
  const worker = async (tenant = "acme") =>
    (await (await app.request(`/internal/peers?tenant=${tenant}`, { headers: { "x-ingest-token": "ingest" } }))
      .json()) as Array<{ id: string; version: string; peer?: unknown }>
  const create = (draft: object = mine, user = "carol") => call("POST", "/api/peers", user, draft)
  const update = (draft: { id: string; [field: string]: unknown }, user = "carol") =>
    call("PUT", `/api/peers/${draft.id}`, user, draft)
  const remove = (id: string, user = "carol") => call("DELETE", `/api/peers/${id}`, user)
  /** What a worker that serves the agent as saved reports. */
  const register = async () => {
    const spec = (await definitions()).agents.find((a) => a.id === "planner")!
    const served = (await worker()).find((p) => p.id === "forecast")!
    const res = await app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({
        id: "planner",
        tenant: "acme",
        name: "Planner",
        description: "Plans",
        riskTier: "standard",
        tools: [],
        peers: ["forecast"],
        specHash: spec.version,
        source: "console",
        integrations: { "peer:forecast": served.version },
        limits: agent.limits
      })
    })
    expect([res.status, res.status === 200 ? "" : await res.text()]).toEqual([200, ""])
  }
  const job = async () => ((await (await call("GET", "/api/jobs", "mia")).json()) as JobView[])[0]!
  const audit = async () =>
    (await Effect.runPromise(store.listAudit(runId("-")))).filter((e) => e.step === "peer").map((e) => e.outcome)
  return { store, app, asked, call, reason, view, definitions, worker, create, update, remove, register, job, audit }
}

const host = "agents.example.com"

describe("remote agents added in the console", () => {
  it("are written by a tenant admin, read by operators and managers too, and by nobody else", async () => {
    const t = await setup()
    for (const user of ["mia", "bob", "alice"]) {
      expect((await t.create(mine, user)).status).toBe(403)
      expect((await t.call("POST", "/api/peers/card", user, { card: mine.card })).status).toBe(403)
    }
    expect((await t.create()).status).toBe(200)
    for (const user of ["mia", "bob", "alice"]) {
      expect((await t.update(mine, user)).status).toBe(403)
      expect((await t.remove("forecast", user)).status).toBe(403)
    }
    expect((await t.call("GET", "/api/peers", "alice")).status).toBe(403)
    for (const user of ["mia", "bob"]) {
      const seen = await t.view(user)
      expect([seen.canCreate, seen.peers.map((p) => p.id)]).toEqual([false, ["forecast", "stock"]])
    }
    expect((await t.view()).canCreate).toBe(true)
    // Another tenant has none of it, and cannot touch it.
    const other = await t.view("zed")
    expect([other.peers, other.keys]).toEqual([[], []])
    expect((await t.remove("forecast", "zed")).status).toBe(404)
    expect(await t.worker("globex")).toEqual([])
    expect(t.asked).toEqual([])
  })

  it("are listed beside those of git, each with its host, and given to a worker with their content", async () => {
    const t = await setup()
    expect((await t.create({ ...mine, description: "  Forecasts demand  ", skill: " forecast " })).status).toBe(200)
    const { secret: _, ...draft } = mine
    const content = { ...mine, capability: "forecast.ask" }
    const version = peerVersion(content).hash
    const view = await t.view()
    expect(view.keys).toEqual(Object.entries(keys).map(([secret, hosts]) => ({ secret, hosts })))
    expect(view.peers).toEqual([
      { ...mine, host, origin: "console", ready: true, version, usedBy: [], createdBy: "carol" },
      {
        id: "stock",
        card: inGit.card,
        skill: "stock",
        secret: "a2a-stock",
        description: inGit.description,
        classification: "internal",
        timeoutSeconds: 60,
        host: "stock.example.com",
        origin: "git",
        ready: true,
        version: peerVersion(inGit).hash,
        usedBy: []
      }
    ])
    // A worker has its own copy of git's; of the console's it is given the content, which is what the hash is of.
    const served = await t.worker()
    expect(served).toEqual(expect.arrayContaining([
      { id: "stock", version: peerVersion(inGit).hash },
      { id: "forecast", version, peer: content }
    ]))
    expect(Schema.decodeUnknownSync(PeerSchema)(served.find((p) => p.id === "forecast")!.peer)).toEqual(content)
    // It may be given to an agent like any other, and its versions are kept.
    expect((await t.definitions()).peers.map((p) => [p.id, p.host])).toContainEqual(["forecast", host])
    const kept = await (await t.call("GET", `/api/definitions/versions/peer/${version}`, "carol")).json()
    expect(kept).toMatchObject({ kind: "peer", name: "peer:forecast", content })
    expect(await t.audit()).toEqual([
      `acme remote agent forecast added (${host}, key a2a-forecast, ${version}) by carol`
    ])
    // One asked without a token has no secret, in its content either.
    expect((await t.create({ ...draft, id: "open" })).status).toBe(200)
    const open = (await t.worker()).find((p) => p.id === "open")!
    expect(open.peer).toEqual({ ...draft, id: "open", capability: "open.ask" })
    expect((await t.audit()).at(-1)).toContain("no key")
  })

  it("send a secret only where the operator lets it go", async () => {
    const t = await setup()
    for (
      const over of [
        { card: "https://other.example.com/.well-known/agent-card.json" },
        { card: "https://agents.example.com.evil.test/card" },
        { secret: "a2a-stock" },
        { secret: "a2a-unknown" },
        { secret: "temporal" },
        { secret: "constructor" }
      ]
    ) {
      const refused = await t.create({ ...mine, ...over })
      expect([over, refused.status]).toEqual([over, 400])
      expect((await refused.json() as { error: string }).error).toContain("may not be sent to")
    }
    expect((await t.view()).peers.map((p) => p.id)).toEqual(["stock"])
    expect((await t.create()).status).toBe(200)
    const moved = { ...mine, card: "https://other.example.com/card" }
    expect((await t.update(moved)).status).toBe(400)
    // Without a secret it may be anywhere.
    const { secret: _, ...open } = moved
    expect((await t.update(open)).status).toBe(200)
  })

  it("are not usable once their secret may no longer go there, and are never asked without it", async () => {
    const opened = await freshStore()
    const before = await setup({ opened })
    await before.create()
    await before.call("POST", "/api/definitions/agents", "carol", agent)
    // The operator takes the host out of the secret's line.
    const t = await setup({ opened, apiKeys: { ...keys, "a2a-forecast": ["other.example.com"] } })
    const seen = (await t.view()).peers.find((p) => p.id === "forecast")!
    expect([seen.ready, seen.secret, seen.usedBy]).toEqual([false, "a2a-forecast", ["planner"]])
    expect((await t.worker()).map((p) => p.id)).toEqual(["stock"])
    expect((await t.definitions()).peers.map((p) => p.id)).toEqual(["stock"])
    const named = await t.call("PUT", "/api/definitions/agents/planner", "carol", { ...agent, name: "Planner 2" })
    expect(await t.reason(named)).toEqual([400, "forecast is not one of this tenant's peers"])
  })

  it("keep their ids apart from git's and from each other, and are at most 50", async () => {
    const t = await setup()
    // Also one this tenant does not have.
    for (const id of ["stock", "elsewhere"]) {
      expect(await t.reason(await t.create({ ...mine, id }))).toEqual([409, "a remote agent in git has this id"])
    }
    expect((await t.create()).status).toBe(200)
    expect(await t.reason(await t.create())).toEqual([409, "a remote agent with this id already exists"])
    for (let i = 1; i < 50; i++) expect((await t.create({ ...mine, id: `p-${i}` })).status).toBe(200)
    expect(await t.reason(await t.create({ ...mine, id: "one-more" }))).toEqual([400, "no more than 50 remote agents"])
    expect((await t.update({ ...mine, description: "Still changes" })).status).toBe(200)
  })

  it("leave an id to git once git has it for the tenant, and can then be taken away whoever names it", async () => {
    const opened = await freshStore()
    const before = await setup({ opened, git: [] })
    await before.create({ ...mine, id: "stock", card: inGit.card, secret: "a2a-stock" })
    expect((await before.view()).peers.map((p) => p.origin)).toEqual(["console"])
    await before.call("POST", "/api/definitions/agents", "carol", { ...agent, peers: ["stock"] })
    const t = await setup({ opened })
    expect((await t.view()).peers.map((p) => [p.id, p.origin, p.version])).toEqual([
      ["stock", "git", peerVersion(inGit).hash]
    ])
    expect(await t.worker()).toEqual([{ id: "stock", version: peerVersion(inGit).hash }])
    expect((await t.remove("stock")).status).toBe(200)
    expect(await t.reason(await t.remove("stock"))).toEqual([409, "this remote agent is defined in git"])
    expect(await t.reason(await t.update({ ...mine, id: "stock" }))).toEqual([409, "a remote agent in git has this id"])
  })

  it.each<[object, string]>([
    [{ id: "Bad Id" }, "id"],
    [{ id: "x".repeat(41) }, "id"],
    [{ card: "ftp://agents.example.com/card" }, "address of the card"],
    [{ card: "agents.example.com" }, "address of the card"],
    [{ card: "https://a:b@agents.example.com/card" }, "address of the card"],
    [{ card: `https://agents.example.com/${"x".repeat(500)}` }, "address of the card"],
    [{ skill: "  " }, "skill"],
    [{ description: "" }, "what it does"],
    [{ description: "x".repeat(501) }, "what it does"],
    [{ classification: "secret" }, "invalid body"],
    [{ timeoutSeconds: 0 }, "how long"],
    [{ timeoutSeconds: 1.5 }, "how long"],
    [{ timeoutSeconds: 86_401 }, "how long"]
  ])("are refused as %j", async (over, said) => {
    const t = await setup()
    const refused = await t.create({ ...mine, ...over })
    expect(refused.status).toBe(400)
    expect((await refused.json() as { error: string }).error).toContain(said)
    expect((await t.view()).peers.map((p) => p.id)).toEqual(["stock"])
  })

  it("make another release when changed, and are not taken away while an agent names them", async () => {
    const t = await setup()
    await t.create()
    expect((await t.call("POST", "/api/definitions/agents", "carol", agent)).status).toBe(200)
    await t.register()
    await t.call("POST", "/api/definitions/jobs", "carol", {
      id: "plan",
      name: "Plan",
      agentId: "planner",
      input: {},
      manual: true
    })
    expect((await t.job()).agent?.peers).toEqual([
      { id: "forecast", description: mine.description, host, classification: "internal" }
    ])
    const admit = await t.call("POST", "/api/jobs/plan/admit", "mia", {
      release: (await t.job()).release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
    expect(admit.status).toBe(200)
    const release = (await t.job()).release
    // Saving it as it is changes nothing.
    expect((await t.update(mine)).status).toBe(200)
    expect((await t.job()).admission.status).toBe("admitted")
    expect((await t.update({ ...mine, description: "Forecasts next month" })).status).toBe(200)
    const changed = await t.job()
    expect(changed.admission.status).toBe("stale")
    expect(changed.release).not.toBe(release)
    expect((await t.call("POST", "/api/jobs/plan/run", "bob")).status).toBe(403)
    // The worker still serves it as it was: not admitted until it has the new one.
    const early = await t.call("POST", "/api/jobs/plan/admit", "mia", {
      release: changed.release,
      view: [],
      edit: [],
      run: ["operator"]
    })
    expect(early.status).toBe(409)
    expect(await t.reason(await t.remove("forecast"))).toEqual([
      409,
      "planner asks this remote agent: take it out of the agent first"
    ])
    const { peers: _, ...without } = agent
    expect((await t.call("PUT", "/api/definitions/agents/planner", "carol", without)).status).toBe(200)
    expect((await t.remove("forecast")).status).toBe(200)
    expect((await t.view()).peers.map((p) => p.id)).toEqual(["stock"])
    expect((await t.audit()).at(-1)).toBe("acme remote agent forecast deleted by carol")
  })

  it("cannot be renamed, or changed when there is none", async () => {
    const t = await setup()
    await t.create()
    expect(await t.reason(await t.call("PUT", "/api/peers/forecast", "carol", { ...mine, id: "other" })))
      .toEqual([400, "the id cannot change: add another remote agent instead"])
    expect((await t.update({ ...mine, id: "nobody" })).status).toBe(404)
    expect((await t.remove("nobody")).status).toBe(404)
  })
})

describe("a card read for the console", () => {
  const card: ReadCardResult = {
    ok: true,
    name: "Forecaster",
    description: "Forecasts",
    wantsToken: true,
    skills: [{ id: "forecast", name: "Forecast", description: "Next month" }]
  }

  it("is read by a worker of the tenant, and on record with its host and the secret's name only", async () => {
    const t = await setup({ answers: card })
    const address = `${mine.card}?tenant=private-words`
    const read = await t.call("POST", "/api/peers/card", "carol", { card: address, secret: "a2a-forecast" })
    expect([read.status, await read.json()]).toEqual([200, card])
    expect((await t.call("POST", "/api/peers/card", "carol", { card: "http://b.internal/card" })).status).toBe(200)
    expect(t.asked).toEqual([
      { tenant: tenantId("acme"), card: address, secret: "a2a-forecast" },
      { tenant: tenantId("acme"), card: "http://b.internal/card" }
    ])
    expect(await t.audit()).toEqual([
      `acme read the card of a remote agent at ${host}, key a2a-forecast by carol`,
      "acme read the card of a remote agent at b.internal, no key by carol"
    ])
    // It saves nothing.
    expect((await t.view()).peers.map((p) => p.id)).toEqual(["stock"])
  })

  it("is not asked for with a secret that may not go there, or at what is no address", async () => {
    const t = await setup({ answers: card })
    for (
      const body of [
        { card: "https://other.example.com/card", secret: "a2a-forecast" },
        { card: mine.card, secret: "temporal" },
        { card: "file:///etc/passwd" },
        { card: "https://a:b@agents.example.com/card" },
        { card: 7 }
      ]
    ) expect([body, (await t.call("POST", "/api/peers/card", "carol", body)).status]).toEqual([body, 400])
    expect(t.asked).toEqual([])
    expect(await t.audit()).toEqual([])
  })

  it("is unanswered when no worker takes it up", async () => {
    const t = await setup()
    const read = await t.call("POST", "/api/peers/card", "carol", { card: mine.card })
    expect([read.status, await read.json()]).toEqual([200, { ok: false, reason: "unanswered" }])
  })
})
