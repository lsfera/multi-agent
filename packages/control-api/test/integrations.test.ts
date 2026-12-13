import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, RecordingController } from "../src/index"
import type { ApiPreview, IntegrationsView } from "../src/types"

const document = {
  openapi: "3.0.3",
  info: { title: "Parcels" },
  paths: {
    "/parcels": { get: { operationId: "listParcels", summary: "List parcels" }, post: { operationId: "createParcel" } },
    "/parcels/{parcelId}": {
      get: {
        operationId: "getParcel",
        parameters: [{ name: "parcelId", in: "path", required: true, schema: { type: "string" } }]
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

const setup = () => {
  const store = new MemoryStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const scopes = {
    levels: ["organization" as const, "tenant" as const],
    organization: {},
    tenants: {
      acme: { teams: [], secrets: ["llm-acme"], apiKeys: { "api-acme-parcels": ["api.parcels.example"] } }
    }
  }
  const app = createApp({ store, auth: devAuth, devAuth, controller: new RecordingController(), scopes })
  const call = (method: string, path: string, user: string, sent?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user)}`, "content-type": "application/json" },
      body: sent === undefined ? undefined : JSON.stringify(sent)
    })
  const create = (over: Record<string, unknown> = {}, user = "carol") =>
    call("POST", "/api/integrations", user, body(over))
  const view = async (user = "carol") =>
    (await (await call("GET", "/api/integrations", user)).json()) as IntegrationsView
  const reason = async (r: Response) => ((await r.json()) as { error: string }).error
  return { store, scopes, call, create, view, reason }
}

describe("API integrations", () => {
  it("are the tenant admin's to create and delete; operators and managers may look", async () => {
    const t = setup()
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

  it("show what a document offers", async () => {
    const t = setup()
    const found =
      (await (await t.call("POST", "/api/integrations/preview", "carol", { document })).json()) as ApiPreview
    expect(found.operations.map((o) => [o.id, o.unsupported ?? "ok"])).toEqual([
      ["listParcels", "ok"],
      ["createParcel", "only GET is supported"],
      ["getParcel", "ok"]
    ])
    const bad = await t.call("POST", "/api/integrations/preview", "carol", { document: { swagger: "2.0" } })
    expect(bad.status).toBe(400)
    const huge = { document: { ...document, padding: "x".repeat(1_100_000) } }
    expect((await t.call("POST", "/api/integrations/preview", "carol", huge)).status).toBe(413)
  })

  it("keep only the chosen operations, with paths from the document and words from the administrator", async () => {
    const t = setup()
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
    expect(t.store.audit.at(-1)?.outcome).toBe(
      "acme parcels created (1 operations of api.parcels.example, key api-acme-parcels) by carol"
    )
  })

  it("send a key only where the operator allowed it", async () => {
    const t = setup()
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
    const t = setup()
    const choose = (id: string) => [{ id, description: "d", classification: "public" }]
    expect((await t.create({ operations: [] })).status).toBe(400)
    expect((await t.create({ operations: choose("createParcel") })).status).toBe(400)
    expect((await t.create({ operations: choose("nothing") })).status).toBe(400)
    expect((await t.create({ id: "Not A Slug" })).status).toBe(400)
    expect((await t.create({ baseUrl: "ftp://api.parcels.example" })).status).toBe(400)
    expect((await t.create({ subscription: { header: "Host", secret: "api-acme-parcels" } })).status).toBe(400)
    expect((await t.create()).status).toBe(200)
    expect((await t.create()).status).toBe(409)
  })
})
