import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator, resolveScope, type Scopes, ScopesSchema } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { Binding, ConfigView } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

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
  tenant: tenantId("acme"),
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

const setup = async (s: Scopes = scopes, jobFields: Record<string, unknown> = {}) => {
  const { store } = await freshStore({ sample: true })
  const job = await Effect.runPromise(decodeJob({
    id: "nightly",
    tenant: "acme",
    name: "Nightly",
    agentId: "refund-agent",
    team: "support",
    input: {},
    manual: true,
    ...jobFields
  }))
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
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
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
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
  const admit = async (grants: Record<string, unknown>) => {
    const listed = await (await call("GET", "/api/jobs", "mia")).json() as Array<{ release: string }>
    return call("POST", "/api/jobs/nightly/admit", "mia", { release: listed[0]!.release, ...grants })
  }
  return { store, controller, probe, call, bind, admit, resolveFor }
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
    expect(await Effect.runPromise(t.store.listBindings(tenantId("acme")))).toEqual([])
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
    expect((await Effect.runPromise(t.store.listAudit(runId("-")))).filter((a) => a.step === "config.binding"))
      .toHaveLength(2)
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
    expect((await t.admit(grants)).status).toBe(200)
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(200)
    expect((await t.probe.started()).at(-1)).toMatchObject({ jobId: "nightly" })
    await t.bind("mia", "job", "nightly", "llm-job")
    const [job] = await (await t.call("GET", "/api/jobs", "mia")).json() as Array<{ admission: { status: string } }>
    expect(job!.admission.status).toBe("stale")
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(403)
  })
})

describe("database logins", () => {
  const DB = "db.shop.url"
  const withShop: Scopes = {
    ...scopes,
    tenants: {
      ...scopes.tenants,
      acme: { ...scopes.tenants.acme!, secrets: ["db-shared", "db-job"], databases: ["shop"] }
    }
  }
  const run = async (jobFields: Record<string, unknown> = {}) => {
    const t = await setup(withShop, jobFields)
    const bindDb = (user: string, level: Binding["level"], scopeId: string, secret: string, slot = DB) =>
      t.call("PUT", "/api/config/bindings", user, { level, scopeId, slot, secret, allowOverride: true })
    const login = async (jobId?: string) =>
      await (await t.resolveFor({ tenant: "acme", slot: DB, ...(jobId ? { jobId } : {}) })).json()
    return { ...t, bindDb, login }
  }

  it("is the job's own when bound, the shared one otherwise", async () => {
    const t = await run()
    expect(await t.login("nightly")).toEqual({})
    expect((await t.bindDb("carol", "tenant", "", "db-shared")).status).toBe(200)
    expect(await t.login("nightly")).toEqual({ secret: "db-shared", level: "tenant" })
    expect((await t.bindDb("mia", "job", "nightly", "db-job")).status).toBe(200)
    expect(await t.login("nightly")).toEqual({ secret: "db-job", level: "job" })
    expect(await t.login()).toEqual({ secret: "db-shared", level: "tenant" })
  })

  it("never falls back to the shared one for a job that needs its own", async () => {
    const t = await run({ ownDatabaseLogin: true })
    await t.bindDb("carol", "tenant", "", "db-shared")
    await t.bindDb("mia", "team", "support", "db-shared")
    expect(await t.login("nightly")).toEqual({})
    await t.bindDb("mia", "job", "nightly", "db-job")
    expect(await t.login("nightly")).toEqual({ secret: "db-job", level: "job" })
  })

  it("gives an unknown job nothing", async () => {
    const t = await run()
    await t.bindDb("carol", "tenant", "", "db-shared")
    expect(await t.login("made-up")).toEqual({})
  })

  it("has no organization level and only the tenant's data sources", async () => {
    const bad = { ...withShop, organization: { [DB]: { secret: "db-shared", allowOverride: true } } }
    expect(Schema.decodeUnknownExit(ScopesSchema)(bad)._tag).toBe("Failure")
    const t = await run()
    expect((await t.bindDb("carol", "tenant", "", "db-shared", "db.payroll.url")).status).toBe(400)
  })

  it("takes a job out of the catalog when its login changes", async () => {
    const t = await run()
    const grants = { view: ["operator"], edit: [], run: ["operator"] }
    expect((await t.admit(grants)).status).toBe(200)
    await t.bindDb("mia", "job", "nightly", "db-job")
    expect((await t.call("POST", "/api/jobs/nightly/run", "bob")).status).toBe(403)
  })
})

describe("the platform's own secrets", () => {
  const acme = { teams: [], secrets: [] }
  const accepts = (over: Record<string, unknown>, organization: Record<string, unknown> = {}) =>
    Effect.runPromise(
      Schema.decodeUnknownEffect(ScopesSchema)({
        levels: ["organization", "tenant"],
        organization,
        tenants: { acme: { ...acme, ...over } }
      }).pipe(Effect.as(true), Effect.catch(() => Effect.succeed(false)))
    )

  it("cannot be listed for a tenant's use, in any of the places that name one", async () => {
    const everywhere = (secret: string) =>
      Promise.all([
        accepts({ secrets: [secret] }),
        accepts({ hookSecrets: [secret] }),
        accepts({ apiKeys: { [secret]: ["api.example.com"] } }),
        accepts({ a2aClients: { partner: secret } }),
        accepts({}, { "llm.anthropic.apiKey": { secret, allowOverride: true } })
      ])
    expect(await everywhere("tickets")).toEqual(Array(5).fill(true))
    for (const name of ["temporal", "Temporal", "temporal.next"]) {
      expect(await everywhere(name), name).toEqual(Array(5).fill(false))
    }
  })
})
