import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator, type Job, seedDemoInto } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { DefinitionsView, IntegrationsView, JobView } from "../src/domain/types"
import type { Store } from "../src/store/store"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const agent = (over: Record<string, unknown> = {}) => ({
  id: "stock-helper",
  name: "Stock helper",
  description: "Says what is out of stock",
  riskTier: "standard",
  instructions: "Answer from the tools.",
  tools: ["stock.listItems"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" },
  ...over
})
const job = (over: Record<string, unknown> = {}) => ({
  id: "stock-daily",
  name: "Daily stock",
  agentId: "stock-helper",
  input: { question: "What is out?" },
  manual: true,
  schedule: { every: "1d", overlap: "skip" },
  ...over
})
const grants = { view: ["operator"], edit: [], run: ["operator"] }

const scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], hookSecrets: ["hook-acme-stripe"] } }
} as const

const setup = async (gitJobs: Job[] = [], given?: Store) => {
  const store = given ?? (await freshStore()).store
  if ((await Effect.runPromise(store.listAgents(tenantId("acme")))).length === 0) {
    await Effect.runPromise(seedDemoInto(store, Date.now()))
  }
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    jobs: gitJobs,
    ingestToken: "ingest",
    scopes: scopes as never
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const reason = async (r: Response) => ((await r.json()) as { error: string }).error
  const addIntegration = () =>
    call("POST", "/api/integrations", "carol", {
      id: "stock",
      baseUrl: "https://stock.example",
      document: {
        openapi: "3.0.0",
        info: { title: "Stock" },
        paths: { "/items": { get: { operationId: "listItems" } } }
      },
      operations: [{ id: "listItems", description: "Items", classification: "internal" }]
    })
  const createAgent = (over: Record<string, unknown> = {}, user = "carol") =>
    call("POST", "/api/definitions/agents", user, agent(over))
  const createJob = (over: Record<string, unknown> = {}, user = "carol") =>
    call("POST", "/api/definitions/jobs", user, job(over))
  const view = async (user = "carol") => (await (await call("GET", "/api/definitions", user)).json()) as DefinitionsView
  const jobs = async (user = "mia") => (await (await call("GET", "/api/jobs", user)).json()) as JobView[]
  const admit = async () =>
    call("POST", "/api/jobs/stock-daily/admit", "mia", { release: (await jobs())[0]!.release, ...grants })
  const scheduled = async () => (await probe.schedules()).map((s) => s.jobId)
  /** The versions a worker reports: the ones saved now. */
  const served = async () => {
    const view = await (await call("GET", "/api/integrations", "carol")).json() as IntegrationsView
    return Object.fromEntries(view.integrations.map((i) => [i.id, i.version]))
  }
  /** What a worker sends once it serves a console agent. */
  const register = async (over: Record<string, unknown> = {}, servedForMs?: number) => {
    const spec = await Effect.runPromise(decodeSpec(agent(over)))
    return app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({
        tenant: "acme",
        id: spec.id,
        name: spec.name,
        description: spec.description,
        riskTier: spec.riskTier,
        specHash: specHash(spec),
        source: "console",
        integrations: await served(),
        tools: [{
          name: "stock.listItems",
          description: "Items",
          sideEffect: "read",
          classification: "internal",
          capability: "stock.read"
        }],
        limits: spec.limits,
        servedForMs
      })
    })
  }
  return {
    app,
    store,
    controller,
    probe,
    call,
    reason,
    addIntegration,
    createAgent,
    createJob,
    view,
    jobs,
    admit,
    scheduled,
    register
  }
}

/** An integration, a console agent a worker has picked up, and a console job for it. */
const made = async () => {
  const t = await setup()
  await t.addIntegration()
  expect((await t.createAgent()).status).toBe(200)
  expect((await t.register()).status).toBe(200)
  expect((await t.createJob()).status).toBe(200)
  return t
}

describe("agents and jobs made in the console: who may", () => {
  it("lets the tenant admin write them, operators and managers look, and nobody else", async () => {
    const t = await setup()
    await t.addIntegration()
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.createAgent({}, user)).status).toBe(403)
      expect((await t.createJob({}, user)).status).toBe(403)
    }
    expect((await t.createAgent()).status).toBe(200)
    expect((await t.createJob()).status).toBe(200)
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.call("DELETE", "/api/definitions/agents/stock-helper", user)).status).toBe(403)
      expect((await t.call("DELETE", "/api/definitions/jobs/stock-daily", user)).status).toBe(403)
    }
    expect((await t.view("mia")).canCreate).toBe(false)
    expect((await t.view("bob")).agents).toHaveLength(1)
    expect((await t.call("GET", "/api/definitions", "alice")).status).toBe(403)
  })

  it("keeps tenants apart, and a job id is used once across them", async () => {
    const t = await made()
    expect((await t.view("zed")).agents).toEqual([])
    expect(await t.jobs("zed")).toEqual([])
    expect((await t.call("DELETE", "/api/definitions/jobs/stock-daily", "zed")).status).toBe(404)
    expect((await t.call("DELETE", "/api/definitions/agents/stock-helper", "zed")).status).toBe(404)
    // globex has its own agent, and may not take acme's job id: their schedules would share a name.
    const theirs = await t.call("POST", "/api/definitions/jobs", "zed", job({ agentId: "absent" }))
    expect(await t.reason(theirs)).toBe("there is no agent absent")
    const [first] = await Effect.runPromise(t.store.listAgents(tenantId("acme")))
    await Effect.runPromise(t.store.upsertAgent({ ...first!, id: "theirs", tenant: tenantId("globex") }))
    const same = await t.call("POST", "/api/definitions/jobs", "zed", job({ agentId: "theirs" }))
    expect([same.status, await t.reason(same)]).toEqual([409, "this job id is already taken"])
  })
})

describe("agents made in the console", () => {
  it("may use only what the saved integrations offer, within limits", async () => {
    const t = await setup()
    expect(await t.reason(await t.createAgent())).toBe("tool stock.listItems is not in the catalog")
    await t.addIntegration()
    for (
      const [over, said] of [
        [{ tools: ["orders.get"] }, "tool orders.get is not in the catalog"],
        [{ tools: ["finish_run"] }, "finish_run is reserved"],
        [{ id: "Bad Id" }, "the id must be lower case letters, digits and dashes"],
        [{ limits: { maxSteps: 1000, approvalTimeoutMs: 1 } }, "no more than 25 steps"],
        [{ instructions: "x".repeat(8_001) }, "the instructions are longer than 8000 characters"],
        [{ model: { id: "m" } }, "choose the model provider: ollama, anthropic or openai"],
        [{ id: "refund-agent" }, "an agent with this id already exists"]
      ] as const
    ) expect(await t.reason(await t.createAgent(over))).toBe(said)
    expect(await t.reason(await t.createAgent({ riskTier: "trusted" }))).toMatch(
      /"standard" \| "low_trust"[^]*riskTier/
    )
    expect((await t.createAgent()).status).toBe(200)
    expect((await t.createAgent()).status).toBe(409)
    expect((await t.view()).agents).toMatchObject([{ id: "stock-helper", createdBy: "carol", ready: false }])
    await t.register()
    expect((await t.view()).agents[0]!.ready).toBe(true)
  })

  it("forgets an agent of git that a worker registered, until one registers it again", async () => {
    const t = await made()
    const ids = async () => (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).map((a) => a.id)
    const forget = (user = "carol") => t.call("DELETE", "/api/agents/refund-agent", user)
    const [known] = (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).filter((a) =>
      a.id === "refund-agent"
    )
    expect(known?.source).toBeUndefined()
    expect((await forget("mia")).status).toBe(403)
    expect((await forget("zed")).status).toBe(404)
    // Its id is taken for as long as it is on the list, whether a worker still serves it or not.
    expect((await t.createAgent({ id: "refund-agent" })).status).toBe(409)
    expect((await forget()).status).toBe(200)
    expect(await ids()).not.toContain("refund-agent")
    expect((await forget()).status).toBe(404)
    expect((await Effect.runPromise(t.store.listAudit(runId("-")))).at(-1)?.outcome).toBe(
      "acme agent refund-agent of git forgotten by carol"
    )
    await Effect.runPromise(t.store.upsertAgent(known!))
    expect(await ids()).toContain("refund-agent")
    // Not one that a job here runs: its schedule would go with it.
    expect(
      (await t.call("POST", "/api/definitions/jobs", "carol", {
        id: "refunds-by-hand",
        name: "Refunds",
        agentId: "refund-agent",
        input: {},
        manual: true
      })).status
    ).toBe(200)
    const held = await forget()
    expect([held.status, await t.reason(held)]).toEqual([409, "job refunds-by-hand uses this agent"])
    expect((await t.createAgent({ id: "refund-agent" })).status).toBe(409)
  })

  it("are not deleted while a lead in git has them in its team", async () => {
    const t = await made()
    const [known] = (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).filter((a) =>
      a.id === "refund-agent"
    )
    await Effect.runPromise(t.store.upsertAgent({ ...known!, team: ["stock-helper"] }))
    const remove = () => t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")
    // (Its job goes first, or that would be the reason.)
    await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")
    const held = await remove()
    expect([held.status, await t.reason(held)]).toEqual([
      409,
      "refund-agent has this agent in its team: take it out first"
    ])
    await Effect.runPromise(t.store.upsertAgent(known!))
    expect((await remove()).status).toBe(200)
  })

  it("forgets only the registration: an agent saved here under the same id stays, with its tests", async () => {
    const t = await made()
    // A file in git took the id of a console agent, so workers serve and register that one.
    expect((await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")).status).toBe(200)
    const [mine] = (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).filter((a) =>
      a.id === "stock-helper"
    )
    const forget = () => t.call("DELETE", "/api/agents/stock-helper", "carol")
    const held = await forget()
    expect([held.status, await t.reason(held)]).toEqual([409, "this agent was made in the console: delete it there"])
    const { source: _, ...ofGit } = mine!
    await Effect.runPromise(t.store.upsertAgent(ofGit))
    await Effect.runPromise(t.store.saveAgentTest({
      tenant: tenantId("acme"),
      agentId: "stock-helper",
      id: "kept",
      version: "sha256:t",
      createdBy: "carol",
      createdAt: new Date().toISOString()
    }))
    expect((await forget()).status).toBe(200)
    expect((await t.view()).agents).toMatchObject([{ id: "stock-helper", ready: false }])
    expect(await Effect.runPromise(t.store.listAgentTests(tenantId("acme"), "stock-helper"))).toHaveLength(1)
    // Deleting is of what was saved here, never of a registration alone.
    expect((await t.call("DELETE", "/api/definitions/agents/refund-agent", "carol")).status).toBe(404)
  })

  it("does not forget a member of a team whose lead a job here runs", async () => {
    const t = await made()
    const [known] = await Effect.runPromise(t.store.listAgents(tenantId("acme")))
    const { source: _, team: __, ...plain } = known!
    await Effect.runPromise(t.store.upsertAgent({ ...plain, id: "member" }))
    await Effect.runPromise(t.store.upsertAgent({ ...plain, id: "lead", team: ["member"] }))
    expect((await t.createJob({ id: "led", agentId: "lead" })).status).toBe(200)
    const forget = () => t.call("DELETE", "/api/agents/member", "carol")
    const held = await forget()
    expect([held.status, await t.reason(held)]).toEqual([409, "job led uses this agent, in the team of lead"])
    expect((await t.call("DELETE", "/api/definitions/jobs/led", "carol")).status).toBe(200)
    expect((await forget()).status).toBe(200)
  })

  it("leads a team only of agents made here that have no team or chat of their own", async () => {
    const t = await made()
    const lead = (team: string[]) => t.createAgent({ id: "desk", tools: [], team })
    expect(await t.reason(await lead(["refund-agent"]))).toBe(
      "refund-agent is not an agent made in the console, so it cannot be in a team made here"
    )
    expect(await t.reason(await lead(["desk"]))).toBe("an agent cannot be in its own team")
    expect((await t.createAgent({ id: "talker", conversation: true })).status).toBe(200)
    expect(await t.reason(await lead(["talker"]))).toBe("talker talks with a person, so it cannot be in a team")
    expect((await lead(["stock-helper"])).status).toBe(200)
    expect(await t.reason(await t.createAgent({ id: "above", tools: [], team: ["desk"] }))).toBe(
      "desk leads a team, so it cannot be in one"
    )

    // A member cannot become what a lead could not have been saved with, nor be deleted from under it.
    const saved = (await t.view()).agents.find((a) => a.id === "stock-helper")!
    const changed = await t.call("PUT", "/api/definitions/agents/stock-helper", "carol", {
      ...saved.spec,
      conversation: true
    })
    expect(await t.reason(changed)).toBe("stock-helper talks with a person, so it cannot be in a team")
    await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")
    const held = await t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")
    expect([held.status, await t.reason(held)]).toEqual([409, "desk has this agent in its team: take it out first"])
    expect((await t.call("DELETE", "/api/definitions/agents/desk", "carol")).status).toBe(200)
    expect((await t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")).status).toBe(200)
  })

  it("keeps a restricted tool out of a team that reads untrusted content", async () => {
    const t = await setup()
    await t.call("POST", "/api/integrations", "carol", {
      id: "vault",
      baseUrl: "https://vault.example",
      document: {
        openapi: "3.0.0",
        info: { title: "Vault" },
        paths: { "/keys": { get: { operationId: "listKeys" } } }
      },
      operations: [{ id: "listKeys", description: "Keys", classification: "restricted" }]
    })
    const make = (id: string, over: Record<string, unknown>) => t.createAgent({ id, tools: [], ...over })
    expect((await make("keeper", { tools: ["vault.listKeys"] })).status).toBe(200)
    expect((await make("reader", { riskTier: "low_trust" })).status).toBe(200)
    const refused = "keeper holds a restricted tool and reader is low_trust: they cannot work in one team"
    expect(await t.reason(await make("desk", { team: ["keeper", "reader"] }))).toBe(refused)
    expect((await make("desk", { team: ["keeper"] })).status).toBe(200)
    expect((await make("open-desk", { team: ["reader"] })).status).toBe(200)
    expect(await t.reason(await make("holding-desk", { tools: ["vault.listKeys"], team: ["reader"] }))).toBe(
      "holding-desk holds a restricted tool and reader is low_trust: they cannot work in one team"
    )
  })

  it("is handed to its tenant's workers only with their token", async () => {
    const t = await made()
    const ask = (tenant: string, token: string) =>
      t.app.request(`/internal/definitions/agents?tenant=${tenant}`, { headers: { "x-ingest-token": token } })
    expect((await (await ask("acme", "ingest")).json()) as unknown[]).toMatchObject([{ id: "stock-helper" }])
    expect(await (await ask("globex", "ingest")).json()).toEqual([])
    expect((await ask("acme", "nope")).status).toBe(403)
  })

  it("cannot be deleted while a job names it, and once deleted a late registration does not bring it back", async () => {
    const t = await made()
    const held = await t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")
    expect([held.status, await t.reason(held)]).toEqual([409, "job stock-daily uses this agent: delete that job first"])
    expect((await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")).status).toBe(200)
    expect((await t.call("DELETE", "/api/definitions/agents/stock-helper", "carol")).status).toBe(200)
    const listed = async () =>
      (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).filter((a) => a.id === "stock-helper")
    expect(await listed()).toEqual([])
    expect((await t.register()).status).toBe(200)
    expect(await listed()).toEqual([])
  })
})

describe("jobs made in the console", () => {
  it("must name an agent, start somehow, and repeat by a checked interval or cron line", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    for (
      const [over, said] of [
        [{ agentId: "nobody" }, "there is no agent nobody"],
        [
          { manual: false, schedule: undefined },
          "choose how the job starts: by hand, on a schedule, by a webhook, by another agent"
        ],
        [{ schedule: { every: "10s", overlap: "skip" } }, "repeat between every 1m and every 365d"],
        [{ schedule: { every: "400d", overlap: "skip" } }, "repeat between every 1m and every 365d"],
        [{ id: "Bad Id" }, "check the id, the name and the interval (for example 1h)"]
      ] as const
    ) expect(await t.reason(await t.createJob(over))).toBe(said)
    // A cron line is checked before it is saved: one Temporal refused would only show when the schedule is made.
    for (
      const [schedule, said] of [
        [{ cron: "0 9 * * 1-5", every: "1h", overlap: "skip" }, "repeat by an interval or by a cron line, not both"],
        [{ cron: "0 9 * * 1-5", overlap: "skip" }, "a cron line needs a timezone"],
        [{ cron: "0 9 * * MON", timezone: "UTC", overlap: "skip" }, "names are not taken"],
        [{ cron: "0 25 * * *", timezone: "UTC", overlap: "skip" }, "the hour must be from 0 to 23"],
        [{ cron: "0 9 * * 1-5", timezone: "Mars/Olympus", overlap: "skip" }, "there is no timezone Mars/Olympus"],
        [{ every: "1h", timezone: "UTC", overlap: "skip" }, "an interval has no timezone"]
      ] as const
    ) expect(await t.reason(await t.createJob({ schedule }))).toContain(said)
    const weekdays = { cron: "0 9 * * 1-5", timezone: "Europe/Rome", overlap: "skip" }
    expect((await t.createJob({ schedule: weekdays })).status).toBe(200)
    expect(
      (await Effect.runPromise(t.store.listJobDefinitions(tenantId("acme")))).find((d) => d.id === "stock-daily")!.job
        .schedule
    ).toEqual(weekdays)
  })

  it("may be started by a webhook, checked with a secret the tenant may use for hooks", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    const push = {
      format: "stripe",
      eventType: "checkout.session.completed",
      secret: "hook-acme-stripe",
      input: { id: "string", amount_total: "number" },
      ratePerMinute: 60,
      maxConcurrent: 5
    }
    for (
      const [over, said] of [
        [{ secret: "llm-acme" }, "llm-acme is not a secret this tenant's webhooks may use"],
        [{ input: { "a.b": "string" } }, "an event field is a name of letters, digits and _"],
        [{ input: { question: "string" } }, "an event field has the name of an input"],
        [{ ratePerMinute: 0 }, "a webhook takes from 1 to 600 events a minute"],
        [{ maxConcurrent: 51 }, "a webhook has from 1 to 50 runs going at once"],
        [{ eventType: "" }, "give the event type the hook takes"]
      ] as const
    ) {
      expect(await t.reason(await t.createJob({ manual: false, schedule: undefined, push: { ...push, ...over } })))
        .toBe(said)
    }
    expect((await t.createJob({ manual: false, schedule: undefined, push })).status).toBe(200)
    expect(
      (await Effect.runPromise(t.store.listJobDefinitions(tenantId("acme")))).find((d) => d.id === "stock-daily")!.job
        .push
    ).toEqual(push)
    expect((await t.jobs())[0]!.push).toEqual(push)
    expect((await t.view()).hookSecrets).toEqual(["hook-acme-stripe"])
  })

  it("is started by hand only when its agent talks with a person", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent({ conversation: true })
    // The job form is told, so that it gives such a job no question of its own.
    expect((await t.view()).chatAgentIds).toContain("stock-helper")
    expect(await t.reason(await t.createJob({ input: {} })))
      .toBe("an agent that talks with a person is started by hand only")
  })

  it("is admitted by a manager, who sees what it does, only once a worker runs that version of the agent", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    await t.createJob()
    expect(await t.jobs()).toMatchObject([{
      id: "stock-daily",
      origin: "console",
      input: { question: "What is out?" },
      agent: { name: "Stock helper", tools: ["stock.listItems"], instructions: "Answer from the tools." },
      admission: { status: "not_admitted" }
    }])
    const early = await t.admit()
    expect([early.status, await t.reason(early)])
      .toEqual([409, "agent stock-helper is not registered: is a worker serving it?"])
    await t.register({ instructions: "An older version." })
    expect((await t.admit()).status).toBe(409)
    await t.register()
    expect((await t.admit()).status).toBe(200)
    expect([(await t.jobs())[0]!.admission.status, await t.scheduled()]).toEqual(["admitted", ["stock-daily"]])
    const run = await t.call("POST", "/api/jobs/stock-daily/run", "bob")
    expect(run.status).toBe(200)
    expect((await t.probe.started())[0]).toMatchObject({ agentId: "stock-helper", jobId: "stock-daily" })
    // On record from its start, though no worker has reported it: it can be opened and stopped.
    const { runId } = (await run.json()) as { runId: string }
    const kept = await t.call("GET", `/api/runs/${runId}`, "bob")
    expect(kept.status).toBe(200)
    expect(((await kept.json()) as { run: unknown }).run).toMatchObject({
      id: runId,
      agentId: "stock-helper",
      requester: "bob",
      status: "running"
    })
  })

  it("keeps the test written with it, and refuses one that expects nothing", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    expect((await t.createJob({ test: { expect: {} } })).status).toBe(400)
    expect((await t.createJob({ test: { expect: { answer: "none" } } })).status).toBe(200)
    expect((await t.jobs())[0]!.test).toEqual({ expect: { answer: "none" } })
  })

  it("loses its schedule and its admission when deleted, so writing it again starts over", async () => {
    const t = await made()
    await t.admit()
    expect(await t.scheduled()).toEqual(["stock-daily"])
    expect((await t.call("DELETE", "/api/definitions/jobs/stock-daily", "carol")).status).toBe(200)
    expect([await t.scheduled(), await t.jobs()]).toEqual([[], []])
    expect((await t.createJob()).status).toBe(200)
    expect((await t.jobs())[0]!.admission.status).toBe("not_admitted")
  })

  it("keeps its schedule after a restart", async () => {
    const t = await made()
    await t.admit()
    const again = await setup([], t.store)
    await again.app.ready()
    expect(await again.scheduled()).toEqual(["stock-daily"])
  })

  it("gives way to a job in git with the same id, which cannot be deleted from the console", async () => {
    const t = await made()
    await t.admit()
    const inGit = await Effect.runPromise(decodeJob({
      id: "stock-daily",
      tenant: "acme",
      name: "From git",
      agentId: "refund-agent",
      input: {},
      manual: true
    }))
    const next = await setup([inGit], t.store)
    expect(await next.jobs()).toMatchObject([{ name: "From git", origin: "git", admission: { status: "stale" } }])
  })

  it("says a job in git is not the console's to delete", async () => {
    const inGit = await Effect.runPromise(
      decodeJob({ id: "from-git", tenant: "acme", name: "G", agentId: "refund-agent", input: {}, manual: true })
    )
    const t = await setup([inGit])
    const refused = await t.call("DELETE", "/api/definitions/jobs/from-git", "carol")
    expect([refused.status, await t.reason(refused)]).toEqual([409, "this job is defined in git"])
    expect(
      await t.reason(
        await t.call("POST", "/api/definitions/jobs", "carol", job({ id: "from-git", agentId: "refund-agent" }))
      )
    )
      .toBe("this job id is already taken")
  })
})

describe("editing what was made in the console", () => {
  const versions = async (t: Awaited<ReturnType<typeof setup>>, kind: string, name: string) =>
    ((await (await t.call("GET", `/api/definitions/versions/${kind}?name=${name}`, "carol")).json()) as unknown[])
      .length

  it("saves an agent again as a new version; its job's admission goes stale once a worker serves that", async () => {
    const t = await made()
    await t.admit()
    const changed = agent({ instructions: "Answer from the tools, briefly." })
    const put = (body: unknown, user = "carol", id = "stock-helper") =>
      t.call("PUT", `/api/definitions/agents/${id}`, user, body)
    for (const user of ["alice", "bob", "mia"]) expect((await put(changed, user)).status).toBe(403)
    const moved = await put(agent({ id: "other-helper" }))
    expect([moved.status, await t.reason(moved)]).toEqual([400, "the id cannot change: make a new agent instead"])
    const inGit = await put({ ...changed, id: "refund-agent" }, "carol", "refund-agent")
    expect([inGit.status, await t.reason(inGit)]).toEqual([409, "this agent is defined in git"])
    expect((await put({ ...changed, id: "absent" }, "carol", "absent")).status).toBe(404)
    expect(await t.reason(await put(agent({ tools: ["orders.get"] })))).toBe("tool orders.get is not in the catalog")

    expect((await put(changed)).status).toBe(200)
    expect((await t.view()).agents[0]).toMatchObject({ updatedBy: "carol", ready: false })
    expect(await versions(t, "agent", "stock-helper")).toBe(2)
    // The admitted release is what the worker still serves, until it picks the change up.
    expect((await t.jobs())[0]!.admission.status).toBe("admitted")
    await t.register({ instructions: "Answer from the tools, briefly." })
    expect([(await t.jobs())[0]!.admission.status, await t.scheduled()]).toEqual(["stale", []])
    expect((await put(changed)).status).toBe(200) // the same again: no new version
    expect(await versions(t, "agent", "stock-helper")).toBe(2)
  })

  it("is not undone by a worker that still serves the version before", async () => {
    const t = await made()
    const changed = { instructions: "Answer from the tools, briefly." }
    expect((await t.call("PUT", "/api/definitions/agents/stock-helper", "carol", agent(changed))).status).toBe(200)
    const says = async (over: Record<string, unknown>, servedForMs: number) => {
      const response = await t.register(over, servedForMs)
      expect(response.status).toBe(200)
      return ((await response.json()) as { current: boolean }).current
    }
    const registered = async () =>
      (await Effect.runPromise(t.store.listAudit(runId("-")))).filter((a) =>
        a.step === "agent.registered" && a.outcome.startsWith("stock-helper")
      ).length
    expect(await says(changed, 10_000)).toBe(true)
    expect((await t.admit()).status).toBe(200)
    const was = await registered()
    for (let i = 0; i < 3; i++) {
      expect(await says({}, 600_000)).toBe(false)
      expect([(await t.jobs())[0]!.admission.status, await t.scheduled()]).toEqual(["admitted", ["stock-daily"]])
      expect(await says(changed, 10_000)).toBe(true)
    }
    expect(await registered()).toBe(was)
    // The version before is put back on purpose: a worker begins to serve it now. What was admitted counts again as soon
    // as a worker begins to serve that.
    expect(await says({}, 0)).toBe(true)
    expect([(await t.jobs())[0]!.admission.status, await t.scheduled()]).toEqual(["stale", []])
    await new Promise((r) => setTimeout(r, 1_100)) // two that begin within 1 s of each other began at once
    expect(await says(changed, 0)).toBe(true)
    expect([(await t.jobs())[0]!.admission.status, await t.scheduled()]).toEqual(["admitted", ["stock-daily"]])
  })

  it("saves a job again: another release, so its admission is stale and its schedule gone at once", async () => {
    const t = await made()
    await t.admit()
    expect(await t.scheduled()).toEqual(["stock-daily"])
    const put = (body: unknown, user = "carol", id = "stock-daily") =>
      t.call("PUT", `/api/definitions/jobs/${id}`, user, body)
    const changed = job({ input: { question: "What is low?" } })
    expect((await put(changed, "mia")).status).toBe(403)
    expect([(await t.jobs("carol"))[0]!.canEdit, (await t.jobs("mia"))[0]!.canEdit]).toEqual([true, false])
    expect(await t.reason(await put(job({ id: "other-daily" })))).toBe("the id cannot change: make a new job instead")
    expect((await put(changed)).status).toBe(200)
    expect(await t.jobs()).toMatchObject([{ input: { question: "What is low?" }, admission: { status: "stale" } }])
    expect(await t.scheduled()).toEqual([])
    expect(await versions(t, "job", "stock-daily")).toBe(2)
  })

  it("leaves a job in git to git", async () => {
    const inGit = await Effect.runPromise(
      decodeJob({ id: "from-git", tenant: "acme", name: "G", agentId: "refund-agent", input: {}, manual: true })
    )
    const t = await setup([inGit])
    const refused = await t.call("PUT", "/api/definitions/jobs/from-git", "carol", job({ id: "from-git" }))
    expect(refused.status).toBe(400) // its agent is not the tenant's to name here, so it fails before that
    const same = await t.call(
      "PUT",
      "/api/definitions/jobs/from-git",
      "carol",
      job({ id: "from-git", agentId: "refund-agent" })
    )
    expect([same.status, await t.reason(same)]).toEqual([409, "this job is defined in git"])
    expect((await t.jobs("carol"))[0]!.canEdit).toBe(false)
  })
})

describe("trying an agent", () => {
  const tryIt = (t: Awaited<ReturnType<typeof setup>>, body: unknown, user = "carol", id = "stock-helper") =>
    t.call("POST", `/api/agents/${id}/try`, user, body)

  it("is for the tenant admin, on an agent a worker serves, as a trial with no job", async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    const early = await tryIt(t, { input: { question: "What is out?" } })
    expect([early.status, await t.reason(early)]).toEqual([409, "no worker serves this agent yet"])
    await t.register()
    for (const user of ["alice", "bob", "mia"]) {
      expect((await tryIt(t, { input: { question: "What is out?" } }, user)).status).toBe(403)
    }
    expect([(await t.view()).canTry, (await t.view("mia")).canTry]).toEqual([true, false])
    expect((await tryIt(t, { input: "What is out?" })).status).toBe(400)
    expect(await t.reason(await tryIt(t, { input: Object.fromEntries([...Array(21)].map((_, i) => [`f${i}`, i])) })))
      .toBe("no more than 20 input fields")

    const res = await tryIt(t, { input: { question: "What is out?" } })
    expect(res.status).toBe(200)
    const { runId } = await res.json() as { runId: string }
    const spec = await Effect.runPromise(decodeSpec(agent()))
    expect((await t.probe.started()).at(-1)).toEqual({
      runId,
      agentId: "stock-helper",
      tenant: "acme",
      requester: "carol",
      input: { question: "What is out?" },
      trial: { agent: specHash(spec) }
    })
    expect((await Effect.runPromise(t.store.listAudit(runId as never))).at(-1)).toMatchObject({
      runId,
      step: "trial.started",
      outcome: "stock-helper by carol"
    })
  })

  it("waits until the worker serves the version just saved", async () => {
    const t = await made()
    await t.call("PUT", "/api/definitions/agents/stock-helper", "carol", agent({ instructions: "Newer." }))
    const early = await tryIt(t, { input: {} })
    expect([early.status, await t.reason(early)])
      .toEqual([409, "the worker has not picked up this version yet: try again shortly"])
    await t.register({ instructions: "Newer." })
    expect((await tryIt(t, { input: {} })).status).toBe(200)
  })
})

describe("testing a job's release", () => {
  /** A job with a test, its agent served by a worker. */
  const tested = async () => {
    const t = await setup()
    await t.addIntegration()
    await t.createAgent()
    await t.register()
    expect((await t.createJob({ test: { expect: { answer: "none" } } })).status).toBe(200)
    return t
  }
  const testIt = (t: Awaited<ReturnType<typeof setup>>, user = "mia") =>
    t.call("POST", "/api/jobs/stock-daily/test", user)
  /** What a worker reports as the trial goes: the run, and the answer it finished with. */
  const finish = async (
    t: Awaited<ReturnType<typeof setup>>,
    runId: string,
    outcome: string,
    answer?: Record<string, unknown>
  ) => {
    const post = (path: string, body: unknown) =>
      t.app.request(`/internal/${path}`, {
        method: "POST",
        headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
        body: JSON.stringify(body)
      })
    const at = "2026-12-14T10:00:00.000Z"
    if (answer) {
      const model = { calls: [], proposal: { type: "finish", output: answer }, durationMs: 1 }
      expect(
        (await post("events", { id: `${runId}:m`, runId, ts: at, attempt: 1, step: 0, kind: "model", ...model }))
          .status
      ).toBe(200)
    }
    if (outcome === "would_write") {
      const held = { tool: "stock.order", args: { item: "x" } }
      expect(
        (await post("events", { id: `${runId}:w`, runId, ts: at, attempt: 1, kind: "would_write", ...held }))
          .status
      ).toBe(200)
    }
    const status = outcome === "succeeded" || outcome === "would_write" ? "succeeded" : "failed"
    const run = { id: runId, tenant: "acme", agentId: "stock-helper", requester: "mia", startedAt: at, summary: {} }
    expect((await post("runs", { ...run, status, outcome, trial: true })).status).toBe(200)
  }
  const latest = async (t: Awaited<ReturnType<typeof setup>>) => (await t.jobs())[0]!.releaseTest

  it("is for managers and the tenant admin, and only for a job with a test", async () => {
    const t = await made() // a job without a test
    const none = await testIt(t)
    expect([none.status, await t.reason(none)]).toEqual([409, "this job has no test: give it one"])
    expect((await t.jobs())[0]!.canTest).toBe(false)
    const u = await tested()
    expect([(await u.jobs("mia"))[0]!.canTest, (await u.jobs("carol"))[0]!.canTest]).toEqual([true, true])
    for (const user of ["alice", "bob", "zed"]) expect([403, 404]).toContain((await testIt(u, user)).status)
    expect((await testIt(u, "carol")).status).toBe(200)
  })

  it("runs the release in force as a trial, and keeps how it went with that release", async () => {
    const t = await tested()
    const { release } = (await t.jobs())[0]!
    const start = async (user = "mia") => ((await (await testIt(t, user)).json()) as { runId: string }).runId

    const first = await start()
    expect((await t.probe.started()).at(-1)).toMatchObject({
      runId: first,
      requester: "mia",
      jobId: "stock-daily",
      input: { question: "What is out?" },
      release: { id: release },
      trial: {}
    })
    expect(await latest(t)).toMatchObject({ runId: first, by: "mia", result: "running" })
    await finish(t, first, "succeeded", { answer: "none" })
    expect(await latest(t)).toMatchObject({ runId: first, result: "pass" })

    const second = await start("carol")
    await finish(t, second, "succeeded", { answer: "some" })
    expect(await latest(t)).toEqual({
      runId: second,
      by: "carol",
      at: expect.any(String),
      result: "fail",
      problems: ["answer: expected none, got \"some\""]
    })

    const third = await start()
    await finish(t, third, "would_write")
    expect(await latest(t)).toMatchObject({ result: "would_write", problems: ["it would call stock.order"] })

    const fourth = await start()
    await finish(t, fourth, "step_limit")
    expect(await latest(t)).toMatchObject({ result: "fail", problems: ["the run ended step_limit"] })

    // Another release has no test yet.
    await t.call(
      "PUT",
      "/api/definitions/jobs/stock-daily",
      "carol",
      job({ name: "Daily stock, renamed", test: { expect: { answer: "none" } } })
    )
    expect((await t.jobs())[0]!.release).not.toBe(release)
    expect(await latest(t)).toBeUndefined()
  })

  it("waits until the worker serves the release", async () => {
    const t = await tested()
    await t.call("PUT", "/api/definitions/agents/stock-helper", "carol", agent({ instructions: "Newer." }))
    const early = await testIt(t)
    expect([early.status, await t.reason(early)])
      .toEqual([409, "the worker has not picked up the agent and its APIs as they are now: try again shortly"])
  })
})
