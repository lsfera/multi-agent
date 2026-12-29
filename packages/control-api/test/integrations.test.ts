import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator, type Job, seedDemoInto } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { ApiPreview, IntegrationsView, JobView } from "../src/domain/types"
import { integrationVersion } from "../src/domain/versions"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const document = {
  openapi: "3.0.3",
  info: { title: "Parcels" },
  paths: {
    "/parcels": { get: { operationId: "listParcels", summary: "List parcels" }, post: { operationId: "createParcel" } },
    "/parcels/{parcelId}": {
      get: {
        operationId: "getParcel",
        parameters: [{ name: "parcelId", in: "path", required: true, schema: { type: "string" } }]
      },
      delete: { operationId: "removeParcel" }
    },
    "/search": {
      get: {
        operationId: "search",
        parameters: [{ name: "x-trace", in: "header", required: true, schema: { type: "string" } }]
      }
    }
  }
}

/** The same, and a payment: a write whose body says how much. */
const paying = {
  ...document,
  paths: {
    ...document.paths,
    "/payments": {
      post: {
        operationId: "payParcel",
        requestBody: {
          required: true,
          content: {
            "application/json": {
              schema: {
                type: "object",
                required: ["parcelId", "price"],
                properties: { parcelId: { type: "string" }, price: { type: "number" }, note: { type: "string" } }
              }
            }
          }
        }
      }
    }
  }
}

const body = (over: Record<string, unknown> = {}) => ({
  id: "parcels",
  baseUrl: "https://API.parcels.example/v1/",
  document,
  operations: [{ id: "getParcel", description: "Where one parcel is", classification: "internal" }],
  subscription: { header: "Ocp-Apim-Subscription-Key", secret: "api-acme-parcels" },
  ...over
})

const setup = async (jobs: Job[] = [], poolSize?: number) => {
  const { store } = await freshStore(poolSize === undefined ? {} : { poolSize })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const scopes = {
    levels: ["organization" as const, "tenant" as const],
    organization: {},
    tenants: {
      acme: { teams: [], secrets: ["llm-acme"], apiKeys: { "api-acme-parcels": ["api.parcels.example"] } },
      globex: { teams: [], secrets: [] }
    }
  }
  const { controller, probe } = await freshTemporal()
  const app = createApp({ store, auth: devAuth, devAuth, controller, scopes, jobs })
  const call = (method: string, path: string, user: string, sent?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: sent === undefined ? undefined : JSON.stringify(sent)
    })
  const create = (over: Record<string, unknown> = {}, user = "carol") =>
    call("POST", "/api/integrations", user, body(over))
  const change = (over: Record<string, unknown> = {}, user = "carol", id = "parcels") =>
    call("PUT", `/api/integrations/${id}`, user, body(over))
  const view = async (user = "carol") =>
    (await (await call("GET", "/api/integrations", user)).json()) as IntegrationsView
  const reason = async (r: Response) => ((await r.json()) as { error: string }).error
  return { store, scopes, controller, probe, call, create, change, view, reason }
}

describe("API integrations", () => {
  it("are the tenant admin's to create and delete; operators and managers may look", async () => {
    const t = await setup()
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.create({}, user)).status).toBe(403)
      expect((await t.call("POST", "/api/integrations/preview", user, { document })).status).toBe(403)
    }
    expect((await t.create()).status).toBe(200)
    expect((await t.view("bob")).canCreate).toBe(false)
    expect((await t.view("mia")).integrations).toHaveLength(1)
    expect((await t.call("GET", "/api/integrations", "alice")).status).toBe(403)
    expect((await t.call("DELETE", "/api/integrations/parcels", "mia")).status).toBe(403)
    expect((await t.call("DELETE", "/api/integrations/parcels", "carol")).status).toBe(200)
    expect((await t.view()).integrations).toEqual([])
    expect((await t.call("DELETE", "/api/integrations/parcels", "carol")).status).toBe(404)
  })

  it("are saved also when an instance may hold one lock at a time", async () => {
    // A pool of two holds one lock: a save that asked for another while it held its own would wait for ever.
    const t = await setup([], 2)
    const both = await Promise.all([
      t.create({ subscription: undefined }),
      t.create({ subscription: undefined }, "zed")
    ])
    expect(both.map((r) => r.status)).toEqual([200, 200])
  })

  it("are tried by the tenant admin, one read at a time, by a worker of the tenant", async () => {
    const t = await setup()
    await t.create({
      document: paying,
      operations: ["getParcel", "payParcel"].map((id) => ({ id, description: id, classification: "internal" }))
    })
    const ask = (tool: string, args: unknown, user = "carol", id = "parcels") =>
      t.call("POST", `/api/integrations/${id}/try`, user, { tool, args })
    for (const user of ["alice", "bob", "mia"]) {
      expect((await ask("parcels.getParcel", { parcelId: "7" }, user)).status).toBe(403)
    }
    expect((await ask("parcels.getParcel", { parcelId: "7" }, "zed")).status).toBe(404)
    expect((await ask("parcels.none", {})).status).toBe(404)
    const pay = await ask("parcels.payParcel", { parcelId: "7", price: 1 })
    expect([pay.status, await t.reason(pay)]).toEqual([
      409,
      "an operation that changes something cannot be tried by hand"
    ])
    const wrong = async (args: unknown) => {
      const answer = await ask("parcels.getParcel", args)
      return [answer.status, await t.reason(answer)]
    }
    expect(await wrong({})).toEqual([400, "parcelId is needed"])
    expect(await wrong({ parcelId: "" })).toEqual([400, "parcelId is needed"])
    expect(await wrong({ parcelId: 7 })).toEqual([400, "parcelId must be a string"])
    expect(await wrong({ parcelId: "7", size: 1 })).toEqual([400, "parcels.getParcel takes no size"])
    expect((await wrong({ parcelId: { nested: true } }))[0]).toBe(400)
    const outcomes = async () => (await Effect.runPromise(t.store.listAudit(runId("-")))).map((e) => e.outcome)
    expect(await outcomes()).toHaveLength(1) // that it was saved: nothing was asked yet

    // No worker is there. What it is asked, and that a call which waits for one is no run.
    const answer = ask("parcels.getParcel", { parcelId: "7" })
    const waiting = async () => {
      for await (const w of t.probe.client.workflow.list({ query: "WorkflowType = 'tryOperation'" })) return w
      return undefined
    }
    await expect.poll(waiting, { timeout: 10_000 }).toBeDefined()
    const { taskQueue, workflowId } = (await waiting())!
    expect(taskQueue).toBe("agent-runs-test.acme")
    expect(await Effect.runPromise(t.controller.openRuns(tenantId("acme")))).toEqual([])
    expect(await Effect.runPromise(t.controller.isRunOf(runId(workflowId), tenantId("acme")))).toBe(false)
    expect(await Effect.runPromise(t.controller.hasWaitingWork(tenantId("acme")))).toBe(true) // so one is woken
    await t.probe.client.workflow.getHandle(workflowId).terminate("test: its time is up")
    expect(await (await answer).json()).toEqual({ ok: false, reason: "unanswered" })
    // The name of what was asked, and never with which values.
    expect((await outcomes()).at(-1)).toBe("acme parcels tried parcels.getParcel by carol")
  })

  it("show what a document offers", async () => {
    const t = await setup()
    const found =
      (await (await t.call("POST", "/api/integrations/preview", "carol", { document })).json()) as ApiPreview
    expect(found.operations.map((o) => [o.id, o.unsupported ?? "ok"])).toEqual([
      ["listParcels", "ok"],
      ["createParcel", "ok"],
      ["getParcel", "ok"],
      ["removeParcel", "a part of the path has no parameter"],
      ["search", "needs a header parameter: x-trace"]
    ])
    const bad = await t.call("POST", "/api/integrations/preview", "carol", { document: { swagger: "2.0" } })
    expect(bad.status).toBe(400)
    const huge = { document: { ...document, padding: "x".repeat(1_100_000) } }
    expect((await t.call("POST", "/api/integrations/preview", "carol", huge)).status).toBe(413)
  })

  it("keep only the chosen operations, with paths from the document and words from the administrator", async () => {
    const t = await setup()
    expect((await t.create()).status).toBe(200)
    const [saved] = (await t.view()).integrations
    expect(saved).toMatchObject({
      id: "parcels",
      title: "Parcels",
      baseUrl: "https://api.parcels.example/v1",
      subscription: { header: "Ocp-Apim-Subscription-Key", secret: "api-acme-parcels" },
      createdBy: "carol",
      keyPermitted: true
    })
    expect(saved!.tools).toEqual([{
      name: "parcels.getParcel",
      operationId: "getParcel",
      path: "/parcels/{parcelId}",
      description: "Where one parcel is",
      classification: "internal",
      capability: "parcels.read",
      parameters: [{ name: "parcelId", in: "path", type: "string", required: true }]
    }])
    expect((await Effect.runPromise(t.store.listAudit(runId("-")))).at(-1)?.outcome).toBe(
      "acme parcels created (1 operations of api.parcels.example, key api-acme-parcels) by carol"
    )
  })

  it("offer a POST as a write, and take the money from the value the administrator names", async () => {
    const t = await setup()
    const pay = (amountParam: string) =>
      t.create({
        document: paying,
        operations: [{ id: "payParcel", description: "Pay for a parcel", classification: "internal", amountParam }]
      })
    // Money is a number that must be there: anything else would let a call pass the limits unmeasured.
    expect((await pay("note")).status).toBe(400)
    expect((await pay("parcelId")).status).toBe(400)
    expect((await pay("nothing")).status).toBe(400)
    expect((await pay("price")).status).toBe(200)
    const [saved] = (await t.view()).integrations
    expect(saved!.tools[0]).toMatchObject({ method: "POST", amountParam: "price", capability: "parcels.write" })
  })

  it("take a form encoded API as it is: named arguments, fixed values, cents, kept fields and a bearer key", async () => {
    const t = await setup()
    ;(t.scopes.tenants.acme.apiKeys as Record<string, string[]>)["stripe-acme"] = ["api.stripe.com"]
    const stripe = JSON.parse(
      readFileSync(new URL("../../../agents/examples/travel/stripe-openapi.json", import.meta.url), "utf8")
    ) as unknown
    const checkout = (over: Record<string, unknown> = {}) => ({
      id: "PostCheckoutSessions",
      description: "A payment page for one flight",
      classification: "internal",
      amountParam: "amount",
      arguments: [
        { field: "line_items[0][price_data][product_data][name]", name: "flight", required: true },
        { field: "line_items[0][price_data][unit_amount]", name: "amount", required: true, scale: 100 }
      ],
      fixed: [
        { field: "mode", value: "payment" },
        { field: "line_items[0][price_data][currency]", value: "usd" },
        { field: "line_items[0][quantity]", value: 1 }
      ],
      keep: ["id", "url"],
      ...over
    })
    const create = (operation: Record<string, unknown>, subscription: Record<string, unknown> = {}) =>
      t.create({
        id: "stripe",
        baseUrl: "https://api.stripe.com",
        document: stripe,
        operations: [operation],
        subscription: { header: "Authorization", scheme: "bearer", secret: "stripe-acme", ...subscription }
      })
    const missing = await create(checkout({ fixed: [{ field: "mode", value: "payment" }] }))
    expect(await t.reason(missing)).toBe(
      "PostCheckoutSessions needs line_items[0][price_data][currency]: offer it to the agent or fix it"
    )
    expect((await create(checkout({ keep: ["not a path"] }))).status).toBe(400)
    expect((await create(checkout(), { header: "x-key" })).status).toBe(400) // a bearer key goes in Authorization
    expect((await create(checkout())).status).toBe(200)

    const [saved] = (await t.view()).integrations
    expect(saved!.subscription).toEqual({ header: "Authorization", scheme: "bearer", secret: "stripe-acme" })
    expect(saved!.tools[0]).toMatchObject({
      name: "stripe.PostCheckoutSessions",
      method: "POST",
      encoding: "form",
      amountParam: "amount",
      keep: ["id", "url"],
      parameters: [
        {
          name: "flight",
          in: "body",
          type: "string",
          required: true,
          field: "line_items[0][price_data][product_data][name]"
        },
        {
          name: "amount",
          in: "body",
          type: "number",
          required: true,
          field: "line_items[0][price_data][unit_amount]",
          scale: 100
        }
      ],
      fixed: [
        { in: "body", field: "mode", value: "payment" },
        { in: "body", field: "line_items[0][price_data][currency]", value: "usd" },
        { in: "body", field: "line_items[0][quantity]", value: 1 }
      ]
    })
    // Its version holds all of it, so a run is held to exactly what was chosen.
    const version = await (await t.call("GET", `/api/definitions/versions/integration/${saved!.version}`, "carol"))
      .json() as { content: { tools: Array<{ fixed?: unknown[] }> } }
    expect(version.content.tools[0]!.fixed).toHaveLength(3)
  })

  it("send a key only where the operator allowed it", async () => {
    const t = await setup()
    for (
      const baseUrl of [
        "https://evil.example/v1",
        "https://api.parcels.example.evil.example/v1",
        "https://api.parcels.example@evil.example/v1"
      ]
    ) expect((await t.create({ baseUrl })).status, baseUrl).toBe(400)
    // Another of the tenant's secrets is not an API key.
    const other = await t.create({ subscription: { header: "x-key", secret: "llm-acme" } })
    expect(await t.reason(other)).toBe("this secret may not be sent to api.parcels.example")
    expect((await t.view()).integrations).toEqual([])

    expect((await t.create()).status).toBe(200)
    delete (t.scopes.tenants.acme.apiKeys as Record<string, string[]>)["api-acme-parcels"]
    expect((await t.view()).integrations[0]!.keyPermitted).toBe(false)
  })

  it("refuse what cannot work, and never replace one that exists", async () => {
    const t = await setup()
    const choose = (id: string) => [{ id, description: "d", classification: "public" }]
    expect((await t.create({ operations: [] })).status).toBe(400)
    expect((await t.create({ operations: choose("search") })).status).toBe(400)
    expect((await t.create({ operations: choose("nothing") })).status).toBe(400)
    expect((await t.create({ id: "Not A Slug" })).status).toBe(400)
    expect((await t.create({ baseUrl: "ftp://api.parcels.example" })).status).toBe(400)
    expect((await t.create({ subscription: { header: "Host", secret: "api-acme-parcels" } })).status).toBe(400)
    expect((await t.create()).status).toBe(200)
    expect((await t.create()).status).toBe(409)
  })
})

describe("a saved API integration", () => {
  const said = { id: "getParcel", description: "Where one parcel is", classification: "internal" }
  /** What the console sends when nobody gave the document again. */
  const reworded = (over: Record<string, unknown> = {}) => ({ document: undefined, operations: [said], ...over })
  const outcomes = async (t: Awaited<ReturnType<typeof setup>>) =>
    (await Effect.runPromise(t.store.listAudit(runId("-")))).map((e) => e.outcome)

  it("is changed in its words, its key and its address without its document, by a tenant admin", async () => {
    const t = await setup()
    ;(t.scopes.tenants.acme.apiKeys as Record<string, string[]>)["api-acme-new"] = ["new.parcels.example"]
    await t.create()
    const [was] = (await t.view()).integrations
    for (const user of ["alice", "bob", "mia"]) expect((await t.change(reworded(), user)).status).toBe(403)
    const res = await t.change(reworded({
      baseUrl: "https://new.parcels.example/v2",
      operations: [{ ...said, description: "Where it is now", classification: "public", keep: ["status"] }],
      subscription: { header: "Authorization", scheme: "bearer", secret: "api-acme-new" }
    }))
    expect(res.status).toBe(200)
    const [now] = (await t.view()).integrations
    expect(now).toMatchObject({
      title: "Parcels",
      baseUrl: "https://new.parcels.example/v2",
      subscription: { header: "Authorization", scheme: "bearer", secret: "api-acme-new" },
      createdBy: "carol",
      createdAt: was!.createdAt,
      updatedBy: "carol",
      updatedAt: expect.any(String)
    })
    // What was read of the document is as it was.
    expect(now!.tools).toEqual([
      { ...was!.tools[0], description: "Where it is now", classification: "public", keep: ["status"] }
    ])
    expect(now!.version).not.toBe(was!.version)
    expect((await outcomes(t)).at(-1)).toBe(
      "acme parcels changed (1 operations of new.parcels.example, key api-acme-new) by carol"
    )
    // Both versions stay to be read.
    for (const { version } of [was!, now!]) {
      expect((await t.call("GET", `/api/definitions/versions/integration/${version}`, "carol")).status).toBe(200)
    }
    // A key that is left out is gone, and so are kept fields.
    expect((await t.change(reworded({ subscription: undefined }))).status).toBe(200)
    const [bare] = (await t.view()).integrations
    expect(bare).not.toHaveProperty("subscription")
    expect(bare!.tools[0]).not.toHaveProperty("keep")
  })

  it("keeps what each value of a body is until its document says otherwise", async () => {
    const t = await setup()
    const pay = {
      id: "payParcel",
      description: "Pay",
      classification: "internal",
      amountParam: "money",
      arguments: [{ field: "price", name: "money", scale: 100, description: "In euros" }],
      fixed: [{ field: "parcelId", value: "p-1" }]
    }
    expect((await t.create({ document: paying, operations: [said, pay] })).status).toBe(200)
    const tools = async () => (await t.view()).integrations[0]!.tools
    const was = await tools()
    const { arguments: _, fixed: __, ...words } = pay
    expect((await t.change(reworded({ operations: [{ ...words, description: "Pay for one" }] }))).status).toBe(200)
    expect(await tools()).toEqual([{ ...was[1], description: "Pay for one" }]) // and the other is offered no more
    expect((await t.change(reworded({ operations: [{ ...words, amountParam: "parcelId" }] }))).status).toBe(400)
    expect(await t.reason(await t.change(reworded({ operations: [pay] })))).toBe(
      "to change which values payParcel is given: give the API's document again"
    )
    expect(await t.reason(await t.change(reworded({ operations: [said] })))).toBe(
      "to add getParcel: give the API's document again"
    )
    // With the document it is read again, whole.
    const again = {
      document: paying,
      operations: [said, { ...pay, fixed: [], arguments: undefined, amountParam: "price" }]
    }
    expect((await t.change(again)).status).toBe(200)
    expect((await tools()).map((x) => [x.name, x.parameters.map((p) => p.name)])).toEqual([
      ["parcels.getParcel", ["parcelId"]],
      ["parcels.payParcel", ["parcelId", "price", "note"]]
    ])
  })

  it("is what it was when nothing changed, whether its document is given or not", async () => {
    const t = await setup()
    await t.create()
    const was = await t.view()
    const written = (await outcomes(t)).length
    expect((await t.change(reworded())).status).toBe(200)
    expect((await t.change()).status).toBe(200)
    expect(await t.view()).toEqual(was)
    expect(await outcomes(t)).toHaveLength(written)
  })

  it("is held to the rules a new one is held to, and is nobody else's", async () => {
    const t = await setup()
    expect((await t.change()).status).toBe(404)
    await t.create()
    const was = await t.view()
    expect(await t.reason(await t.change({ id: "other" }))).toBe(
      "the id cannot change: make a new integration instead"
    )
    expect((await t.change(reworded({ operations: [] }))).status).toBe(400)
    expect((await t.change(reworded({ baseUrl: "https://evil.example" }))).status).toBe(400)
    expect((await t.change(reworded({ subscription: { header: "x-key", secret: "llm-acme" } }))).status).toBe(400)
    expect((await t.change({ operations: [{ ...said, id: "search" }] })).status).toBe(400)
    expect((await t.change(reworded(), "zed")).status).toBe(404) // another tenant's admin
    expect(await t.view()).toEqual(was)
  })

  it("does not lose what an agent uses", async () => {
    const t = await setup()
    const list = { id: "listParcels", description: "All parcels", classification: "internal" }
    await t.create({ operations: [said, list] })
    const spec = {
      id: "clerk",
      name: "Clerk",
      description: "Finds parcels",
      riskTier: "standard",
      model: { provider: "anthropic", id: "claude-sonnet-5-6" },
      instructions: "Say where the parcel is.",
      tools: ["parcels.getParcel"],
      limits: { maxSteps: 5, approvalTimeoutMs: 60_000 },
      output: { found: { type: "boolean", description: "Whether it was found" } }
    }
    const made = await t.call("POST", "/api/definitions/agents", "carol", spec)
    expect(made.status, await made.clone().text()).toBe(200)
    const without = await t.change(reworded({ operations: [list] }))
    expect(without.status).toBe(409)
    expect(await t.reason(without)).toMatch(/^agent clerk would no longer work: .*parcels\.getParcel/)
    // Before one is deleted, which is not held back, it says who uses it.
    await t.create({ id: "unrelated" })
    const usedBy = async () => (await t.view("mia")).integrations.map((i) => [i.id, i.usedBy])
    expect(await usedBy()).toEqual([["parcels", ["clerk"]], ["unrelated", []]])
    // Served by a worker as it is now. What is saved counts from then on, not what the worker said before it.
    await Effect.runPromise(seedDemoInto(t.store, Date.now()))
    const [some] = await Effect.runPromise(t.store.listAgents(tenantId("acme")))
    const tools = [{ ...some!.tools[0]!, name: "parcels.getParcel" }]
    await Effect.runPromise(t.store.upsertAgent({ ...some!, id: "clerk", source: "console", tools }))
    expect(await usedBy()).toEqual([["parcels", ["clerk"]], ["unrelated", []]])
    expect(
      (await t.call("PUT", "/api/definitions/agents/clerk", "carol", { ...spec, tools: ["unrelated.getParcel"] }))
        .status
    ).toBe(200)
    expect(await usedBy()).toEqual([["parcels", []], ["unrelated", ["clerk"]]])
    await t.call("PUT", "/api/definitions/agents/clerk", "carol", spec)
    expect((await t.view()).integrations[0]!.tools).toHaveLength(2)
    expect((await t.change(reworded({ operations: [said] }))).status).toBe(200) // nobody uses the other
  })
})

describe("a job whose agent reads an API", () => {
  const admitted = async () => {
    const job = await Effect.runPromise(decodeJob({
      id: "parcels-daily",
      tenant: "acme",
      name: "Daily parcels",
      agentId: "refund-agent",
      input: {},
      manual: true,
      schedule: { every: "1d", overlap: "skip" }
    }))
    const t = await setup([job])
    await Effect.runPromise(seedDemoInto(t.store, Date.now()))
    const refundAgent = (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).find((a) =>
      a.id === "refund-agent"
    )!
    await Effect.runPromise(
      t.store.upsertAgent({ ...refundAgent, tools: [{ ...refundAgent.tools[0]!, name: "parcels.getParcel" }] })
    )
    await t.create()
    const listed = async () => ((await (await t.call("GET", "/api/jobs", "mia")).json()) as JobView[])[0]!
    /** The worker picks up what is saved, and reports the versions it serves. */
    const pickUp = async () => {
      const saved = await Effect.runPromise(t.store.listIntegrations(tenantId("acme")))
      const integrations = Object.fromEntries(saved.map((i) => [i.id, integrationVersion(i).hash]))
      const agent = (await Effect.runPromise(t.store.listAgents(tenantId("acme")))).find((a) =>
        a.id === "refund-agent"
      )!
      await Effect.runPromise(t.store.upsertAgent({ ...agent, integrations }))
    }
    const admit = async () => {
      await pickUp()
      return t.call("POST", "/api/jobs/parcels-daily/admit", "mia", {
        release: (await listed()).release,
        view: ["operator"],
        edit: [],
        run: ["operator"]
      })
    }
    expect((await admit()).status).toBe(200)
    const status = async () => (await listed()).admission.status
    const scheduled = async () => (await t.probe.schedules()).map((s) => s.jobId)
    const run = async () => (await t.call("POST", "/api/jobs/parcels-daily/run", "bob")).status
    const remove = (id = "parcels") => t.call("DELETE", `/api/integrations/${id}`, "carol")
    return { ...t, admit, status, scheduled, run, remove }
  }

  it("leaves the catalog when the integration is deleted, and stays out when it comes back different", async () => {
    const t = await admitted()
    expect([await t.status(), await t.scheduled()]).toEqual(["admitted", ["parcels-daily"]])
    await t.remove()
    expect([await t.status(), await t.scheduled(), await t.run()]).toEqual(["stale", [], 403])
    await t.create({ baseUrl: "https://api.parcels.example/v2" })
    expect([await t.status(), await t.scheduled()]).toEqual(["stale", []])
    await t.admit()
    expect([await t.status(), await t.scheduled(), await t.run()]).toEqual(["admitted", ["parcels-daily"], 200])
  })

  it("leaves the catalog when the integration is changed in place, and comes back once admitted", async () => {
    const t = await admitted()
    expect((await t.view()).integrations[0]!.usedBy).toEqual(["refund-agent"])
    // In a namespace made just now, Temporal answers about a schedule only seconds later (its own worker for the
    // namespace takes a while to start), so this is one read that waits, not a poll with a limit of its own.
    expect(await t.scheduled()).toEqual(["parcels-daily"])
    const words = [{ id: "getParcel", description: "Other", classification: "internal" }]
    expect((await t.change({ document: undefined, operations: words })).status).toBe(200)
    expect([await t.status(), await t.scheduled(), await t.run()]).toEqual(["stale", [], 403])
    await t.admit()
    expect([await t.status(), await t.scheduled(), await t.run()]).toEqual(["admitted", ["parcels-daily"], 200])
    // Its agent is in git, and names the tool that would go.
    const gone = await t.change({ operations: [{ ...words[0], id: "listParcels" }] })
    expect(await t.reason(gone)).toBe(
      "agent refund-agent, in git, would no longer work: tool parcels.getParcel is not in the catalog"
    )
    expect(await t.status()).toBe("admitted")
  })

  it.each([
    ["another description", { operations: [{ id: "getParcel", description: "Other", classification: "internal" }] }],
    ["another sensitivity", {
      operations: [{ id: "getParcel", description: "Where one parcel is", classification: "public" }]
    }],
    ["another operation", {
      operations: [
        { id: "getParcel", description: "Where one parcel is", classification: "internal" },
        { id: "listParcels", description: "All parcels", classification: "internal" }
      ]
    }],
    ["no key", { subscription: undefined }]
  ])("is stale when the integration is saved again with %s", async (_, over) => {
    const t = await admitted()
    await t.remove()
    expect((await t.create(over)).status).toBe(200)
    expect(await t.status()).toBe("stale")
  })

  it("stays admitted when the same definition is saved again, or another API changes", async () => {
    const t = await admitted()
    await t.create({ id: "unrelated" })
    await t.remove("unrelated")
    expect(await t.status()).toBe("admitted")
    await t.remove()
    await t.create()
    expect([await t.status(), await t.scheduled()]).toEqual(["admitted", ["parcels-daily"]])
  })
})
