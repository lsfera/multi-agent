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
  const view = async (user = "carol") =>
    (await (await call("GET", "/api/integrations", user)).json()) as IntegrationsView
  const reason = async (r: Response) => ((await r.json()) as { error: string }).error
  return { store, scopes, controller, probe, call, create, view, reason }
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
