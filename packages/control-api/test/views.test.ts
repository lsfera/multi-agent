import {
  AgentsSchema,
  ApiPreviewSchema,
  AuthConfigSchema,
  ConfigViewSchema,
  DefinitionsViewSchema,
  DevUsersSchema,
  IntegrationsViewSchema,
  JobsSchema,
  MeSchema,
  PluginsSchema,
  TenantSettingsSchema,
  VersionInfoSchema
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { createApp, decodeJob, demoUsers, DevAuthenticator } from "../src"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

// The console decodes every answer with these schemas, so what the API really answers must fit them: this runs the
// real handlers and reads the answers the way the console does.

const document = {
  openapi: "3.0.3",
  info: { title: "Parcels" },
  paths: {
    "/parcels/{id}": {
      get: {
        operationId: "getParcel",
        parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }]
      }
    }
  }
}
const entry = {
  id: "kb",
  title: "Knowledge base",
  publisher: "p",
  description: "d",
  license: "MIT",
  version: "1.0.0",
  image: "example/kb@sha256:abc",
  source: "manual",
  hash: "sha256:reviewed",
  assessment: ["reviewed"],
  secrets: [{ slot: "mcp.kb.password", description: "db password" }],
  tools: [{
    name: "orders.get",
    description: "d",
    sideEffect: "read" as const,
    classification: "public",
    capability: "kb.read",
    parameters: { id: { type: "string" as const, required: true } }
  }]
}

describe("what the console reads", () => {
  it("fits the schemas, on every answer", async () => {
    const { store } = await freshStore({ sample: true })
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const gitJob = await Effect.runPromise(decodeJob({
      id: "nightly",
      tenant: "acme",
      name: "Nightly",
      agentId: "refund-agent",
      input: { orderId: "o-1" },
      manual: true,
      schedule: { every: "15m", overlap: "skip" },
      test: { expect: { ok: true } }
    }))
    const app = createApp({
      store,
      auth: devAuth,
      devAuth,
      controller: temporal.controller,
      jobs: [gitJob],
      scopes: {
        levels: ["organization", "tenant", "team"],
        organization: {},
        tenants: {
          acme: { teams: ["ops"], secrets: ["kb-acme", "api-key"], apiKeys: { "api-key": ["api.parcels.example"] } }
        }
      },
      plugins: { list: () => [entry], content: () => undefined, call: () => Effect.succeed({}) },
      ingestToken: "ingest",
      installerToken: "installer"
    })
    const call = (method: string, path: string, user: string, body?: unknown) =>
      app.request(path, {
        method,
        headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      })
    const read = async <S extends Schema.Decoder<unknown>>(
      schema: S,
      method: string,
      path: string,
      user: string,
      body?: unknown
    ) => {
      const res = await call(method, path, user, body)
      expect(res.status, `${method} ${path}`).toBe(200)
      return Schema.decodeUnknownSync(schema)(await res.json())
    }

    // set things up so the views have something in them
    await call("PUT", "/api/config/bindings", "carol", {
      level: "tenant",
      scopeId: "",
      slot: "mcp.kb.password",
      secret: "kb-acme",
      allowOverride: true
    })
    await call("POST", "/api/plugins/kb/grant", "carol", { entryHash: entry.hash, tools: ["orders.get"], reason: "ok" })
    expect(
      (await call("POST", "/api/integrations", "carol", {
        id: "parcels",
        baseUrl: "https://api.parcels.example/v1",
        document,
        operations: [{ id: "getParcel", description: "One parcel", classification: "internal" }],
        subscription: { header: "x-key", secret: "api-key" }
      })).status
    ).toBe(200)
    expect(
      (await call("POST", "/api/definitions/agents", "carol", {
        id: "helper",
        name: "Helper",
        description: "d",
        riskTier: "standard",
        instructions: "Answer.",
        tools: ["parcels.getParcel"],
        output: { answer: { type: "string", description: "The answer" } },
        limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
        model: { provider: "ollama", id: "stand-in" }
      })).status
    ).toBe(200)

    await read(AuthConfigSchema, "GET", "/auth/config", "alice")
    expect((await read(DevUsersSchema, "GET", "/auth/dev-users", "alice")).length).toBeGreaterThan(0)
    expect((await read(MeSchema, "GET", "/api/me", "mia")).user.id).toBe("mia")
    expect(await read(TenantSettingsSchema, "GET", "/api/settings", "carol")).toMatchObject({ tenant: "acme" })
    expect((await read(AgentsSchema, "GET", "/api/agents", "carol")).length).toBeGreaterThan(0)
    expect((await read(DefinitionsViewSchema, "GET", "/api/definitions", "carol")).agents).toHaveLength(1)
    expect((await read(IntegrationsViewSchema, "GET", "/api/integrations", "carol")).integrations).toHaveLength(1)
    expect((await read(ApiPreviewSchema, "POST", "/api/integrations/preview", "carol", { document })).operations)
      .toHaveLength(1)
    expect((await read(PluginsSchema, "GET", "/api/plugins", "carol"))[0]?.grant?.serverId).toBe("kb")
    expect((await read(ConfigViewSchema, "GET", "/api/config", "carol")).scopes.length).toBeGreaterThan(0)

    // a job before and after it is admitted, with its schedule
    const before = await read(JobsSchema, "GET", "/api/jobs", "mia")
    expect(before[0]?.admission.status).toBe("not_admitted")
    await call("POST", "/api/jobs/nightly/admit", "mia", {
      release: before[0]?.release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
    const after = await read(JobsSchema, "GET", "/api/jobs", "mia")
    expect(after[0]?.admission).toMatchObject({ status: "admitted", versions: { job: expect.any(String) } })
    expect(after[0]?.schedule?.every).toBe("15m")
    const versions = await read(
      Schema.Array(VersionInfoSchema),
      "GET",
      "/api/definitions/versions/job?name=nightly",
      "mia"
    )
    expect(versions).toHaveLength(1)
  })
})
