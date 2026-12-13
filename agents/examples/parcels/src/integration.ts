import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import { manifestOf, mcpCatalog, serveRest } from "@agent-platform/arc-mcp"
import { createApp, demoUsers, DevAuthenticator, MemoryStore, RecordingController } from "@agent-platform/control-api"
import type { ApiIntegration } from "@agent-platform/control-api/types"
import { Data, Effect, Redacted } from "effect"
import { KEY_HEADER_NAME, openApi } from "./api"

// Adds the integration the way the console's wizard does (the same request, by a tenant admin), then does by hand what
// the platform does not do yet: run its MCP server and hand its tools to an agent.

export class IntegrationFailed extends Data.TaggedError("IntegrationFailed")<{ readonly reason: string }> {}

const TENANT = "acme"
const SECRET = "api-acme-parcels"

const create = (baseUrl: string) =>
  Effect.gen(function*() {
    const auth = new DevAuthenticator("parcels-example", demoUsers)
    const app = yield* Effect.acquireRelease(
      Effect.sync(() =>
        createApp({
          store: new MemoryStore(),
          auth,
          devAuth: auth,
          controller: new RecordingController(),
          scopes: {
            levels: ["organization", "tenant"],
            organization: {},
            // What the platform owner writes in scopes.json: this secret may only go to this host.
            tenants: { [TENANT]: { teams: [], secrets: [], apiKeys: { [SECRET]: [new URL(baseUrl).hostname] } } }
          }
        })
      ),
      (a) => Effect.promise(() => a.dispose())
    )
    const call = (path: string, body?: unknown) =>
      Effect.promise(async () => {
        const response = await app.request(path, {
          method: body === undefined ? "GET" : "POST",
          headers: { authorization: `Bearer ${auth.issue("carol")}`, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })
        return { status: response.status, json: await response.json() as unknown }
      })
    const created = yield* call("/api/integrations", {
      id: "parcels",
      baseUrl,
      document: openApi,
      operations: [
        {
          id: "listParcels",
          description: "List parcels: id, status, city, valueEur, recipient",
          classification: "internal"
        },
        { id: "getParcel", description: "Read one parcel by id", classification: "internal" }
      ],
      subscription: { header: KEY_HEADER_NAME, secret: SECRET }
    })
    if (created.status !== 200) {
      return yield* Effect.fail(new IntegrationFailed({ reason: JSON.stringify(created.json) }))
    }
    const list = (yield* call("/api/integrations")).json as { integrations: ApiIntegration[] }
    return list.integrations[0]!
  })

/** The integration's tools as catalog entries, served by its MCP server for as long as the scope lives. */
export const integrationCatalog = (baseUrl: string, secrets: SecretStore) =>
  Effect.gen(function*() {
    const saved = yield* create(baseUrl)
    const definition = {
      id: saved.id,
      baseUrl: saved.baseUrl,
      ...(saved.subscription ? { subscription: { header: saved.subscription.header } } : {}),
      tools: saved.tools.map((t) => ({ ...t, parameters: [...t.parameters] }))
    }
    const server = yield* Effect.acquireRelease(
      // The API here is on this machine, which the server only reaches because it is listed.
      Effect.promise(() => serveRest({ integration: definition, internalHosts: new Set(["127.0.0.1"]) })),
      (s) => Effect.promise(s.close)
    )
    return yield* mcpCatalog({
      manifest: manifestOf(definition),
      connections: { [TENANT]: { transport: "http", url: server.url } },
      secrets,
      callKey: () => requireSecret(secrets, saved.subscription!.secret).pipe(Effect.map(Redacted.value))
    })
  })
