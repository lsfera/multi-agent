import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import {
  createApp,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  MemoryStore,
  RecordingController,
  resolveScope,
  type Scopes,
  ScopesSchema,
  seedDemo
} from "../src/index"
import type { Binding, ConfigView } from "../src/types"

const SLOT = "llm.anthropic.apiKey"
const scopes: Scopes = {
  levels: ["organization", "tenant", "team", "job"],
  organization: { [SLOT]: { secret: "llm-default", allowOverride: true } },
  tenants: {
    acme: { teams: ["support"], secrets: ["llm-acme", "llm-support", "llm-job"] },
    globex: { teams: [], secrets: ["llm-globex"] }
  }
}
const binding = (level: Binding["level"], scopeId: string, secret: string, allowOverride = true): Binding => ({
  tenant: "acme",
  level,
  scopeId,
  slot: SLOT,
  secret,
  allowOverride,
  setBy: "x",
  setAt: "2026-12-13T00:00:00.000Z"
})
const target = { tenant: "acme", team: "support", jobId: "nightly" }
const inForce = (bindings: Binding[], s = scopes) => resolveScope(s, bindings, target, SLOT).effective?.secret

describe("resolving a slot", () => {
  it("takes the most specific binding", () => {
    const tenant = binding("tenant", "", "llm-acme")
    const team = binding("team", "support", "llm-support")
    const job = binding("job", "nightly", "llm-job")
    expect(inForce([])).toBe("llm-default")
    expect(inForce([tenant])).toBe("llm-acme")
    expect(inForce([job, team, tenant])).toBe("llm-job")
    expect(inForce([binding("job", "another", "llm-job")])).toBe("llm-default")
  })

  it("stops where a wider binding forbids override", () => {
    const locked = binding("tenant", "", "llm-acme", false)
    expect(inForce([locked, binding("job", "nightly", "llm-job")])).toBe("llm-acme")
  })

  it("ignores levels the customer does not use", () => {
    const flat: Scopes = { ...scopes, levels: ["organization", "job"] }
    expect(inForce([binding("tenant", "", "llm-acme")], flat)).toBe("llm-default")
  })

  it("fails closed on a name the tenant may no longer use, instead of falling back", () => {
    expect(inForce([binding("tenant", "", "llm-globex")])).toBeUndefined()
  })

  it("refuses a levels list that is out of order", () => {
    const bad = { ...scopes, levels: ["tenant", "organization"] }
    expect(Schema.decodeUnknownExit(ScopesSchema)(bad)._tag).toBe("Failure")
  })
})

const setup = async (s: Scopes = scopes) => {
  const store = new MemoryStore()
  seedDemo(store)
  const job = await Effect.runPromise(decodeJob({
    id: "nightly",
    tenant: "acme",
    name: "Nightly",
    agentId: "refund-agent",
    team: "support",
    input: {},
    manual: true
  }))
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const controller = new RecordingController()
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    jobs: [job],
    scopes: s,
    ingestToken: "ingest"
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user)}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const bind = (user: string, level: Binding["level"], scopeId: string, secret: string, allowOverride = true) =>
    call("PUT", "/api/config/bindings", user, { level, scopeId, slot: SLOT, secret, allowOverride })
  const resolveFor = async (body: unknown, token = "ingest") =>
    app.request("/internal/bindings/resolve", {
      method: "POST",
      headers: { "x-ingest-token": token, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
  return { store, controller, call, bind, resolveFor }
}

describe("binding through the API (Cedar)", () => {
  it("gives the tenant level to the tenant admin and team and job levels to managers", async () => {
    const t = await setup()
    expect((await t.bind("mia", "tenant", "", "llm-acme")).status).toBe(403)
    expect((await t.bind("bob", "tenant", "", "llm-acme")).status).toBe(403)
    expect((await t.bind("carol", "tenant", "", "llm-acme")).status).toBe(200)
    expect((await t.bind("carol", "team", "support", "llm-support")).status).toBe(403)
    expect((await t.bind("mia", "team", "support", "llm-support")).status).toBe(200)
    expect((await t.bind("mia", "job", "nightly", "llm-job")).status).toBe(200)
  })

  it("withholds override from everyone below", async () => {
    const t = await setup()
    await t.bind("carol", "tenant", "", "llm-acme", false)
    expect((await t.bind("mia", "job", "nightly", "llm-job")).status).toBe(403)
  })

  it("lets the organization withhold override from the tenant", async () => {
    const t = await setup({ ...scopes, organization: { [SLOT]: { secret: "llm-default", allowOverride: false } } })
    expect((await t.bind("carol", "tenant", "", "llm-acme")).status).toBe(403)
  })

  it("refuses another tenant's secret name, unknown scopes and other tenants' managers", async () => {
    const t = await setup()
    expect((await t.bind("carol", "tenant", "", "llm-globex")).status).toBe(400)
    expect((await t.bind("mia", "team", "nope", "llm-support")).status).toBe(404)
    expect((await t.bind("zed", "job", "nightly", "llm-globex")).status).toBe(404)
    expect(await Effect.runPromise(t.store.listBindings("acme"))).toEqual([])
  })

  it("shows what applies at each scope and where it came from, never a value", async () => {
    const t = await setup()
    await t.bind("carol", "tenant", "", "llm-acme")
    const view = await (await t.call("GET", "/api/config", "mia")).json() as ConfigView
    const job = view.scopes.find((s) => s.level === "job")!.slots.find((s) => s.slot === SLOT)!
    expect(job.effective).toEqual({ level: "tenant", secret: "llm-acme" })
    expect(job.canSet).toBe(true)
    expect(view.scopes.find((s) => s.level === "tenant")!.slots.find((s) => s.slot === SLOT)!.canSet).toBe(false)
    expect((await t.call("GET", "/api/config", "bob")).status).toBe(403)
  })

  it("removes a binding and audits both changes", async () => {
    const t = await setup()
    await t.bind("mia", "job", "nightly", "llm-job")
    const key = { level: "job", scopeId: "nightly", slot: SLOT }
    expect((await t.call("DELETE", "/api/config/bindings", "bob", key)).status).toBe(403)
    expect((await t.call("DELETE", "/api/config/bindings", "mia", key)).status).toBe(200)
    expect(t.store.audit.filter((a) => a.step === "config.binding")).toHaveLength(2)
  })

  it("answers the platform's services with a name, only with the ingest token", async () => {
    const t = await setup()
    await t.bind("mia", "team", "support", "llm-support")
    const ask = { tenant: "acme", jobId: "nightly", slot: SLOT }
    expect((await t.resolveFor(ask, "wrong")).status).toBe(403)
    expect(await (await t.resolveFor(ask)).json()).toEqual({ secret: "llm-support", level: "team" })
    expect(await (await t.resolveFor({ ...ask, slot: "llm.openai.apiKey" })).json()).toEqual({})
  })

  it("takes a job out of the catalog when the key it was admitted with changes", async () => {
    const t = await setup()
    const grants = { view: ["operator"], edit: [], run: ["operator"] }
    expect((await t.call("POST", "/api/jobs/nightly/admit", "mia", grants)).status).toBe(200)
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(200)
    expect(t.controller.started.at(-1)).toMatchObject({ jobId: "nightly" })
    await t.bind("mia", "job", "nightly", "llm-job")
    const [job] = await (await t.call("GET", "/api/jobs", "mia")).json() as Array<{ admission: { status: string } }>
    expect(job!.admission.status).toBe("stale")
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(403)
  })
})
