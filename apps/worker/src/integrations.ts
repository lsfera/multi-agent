import { requireSecret, type SecretStore, staticSecrets } from "@agent-platform/arc-config"
import { type AgentSpec, specHash, type ToolCatalog } from "@agent-platform/arc-llm"
import { decodeIntegration, type Integration, manifestOf, mcpCatalog, serveRest } from "@agent-platform/arc-mcp"
import { canonicalHash, ToolFailed } from "@agent-platform/arc-runtime"
import { fetchIntegrations } from "@agent-platform/control-api"
import { Data, Effect, Redacted } from "effect"
import { randomBytes } from "node:crypto"

// The API integrations saved in the console, as tools. An agent spec names a tool `<integration>.<operation>`; each
// integration it names is served by its MCP server inside this process, reachable only with a token made here.

/** The control API, as this worker's tenant sees it. */
export interface ControlApi {
  apiUrl: string
  ingestToken: string
  tenant: string
}

export class IntegrationChanged
  extends Data.TaggedError("IntegrationChanged")<{ readonly id: string; readonly cause?: unknown }>
{}

/** The integration a tool name belongs to: `<integration>.<operation>`. */
export const integrationOf = (tool: string) => {
  const [id = tool] = tool.split(".")
  return id
}

export class IntegrationNotServed
  extends Data.TaggedError("IntegrationNotServed")<{ readonly id: string; readonly cause?: unknown }>
{}

export const savedIntegrations = (api: ControlApi) =>
  Effect.map(
    fetchIntegrations(api.apiUrl, api.ingestToken, api.tenant),
    (all) => new Map(all.map((i) => [i.id, i]))
  )
type Saved = Effect.Success<ReturnType<typeof fetchIntegrations>>[number]

/** What the server is built from. Its hash tells whether the saved integration is still the one being served. */
const definitionOf = (i: Saved) => ({
  id: i.id,
  baseUrl: i.baseUrl,
  ...(i.subscription
    ? {
      subscription: {
        header: i.subscription.header,
        ...(i.subscription.scheme ? { scheme: i.subscription.scheme } : {})
      }
    }
    : {}),
  tools: i.tools
})

/** Which agents can be served with what is saved now, why the others cannot, and the integrations those need. */
export const plan = (specs: ReadonlyArray<AgentSpec>, saved: ReadonlyMap<string, Saved>) =>
  Effect.gen(function*() {
    const ready: AgentSpec[] = []
    const skipped: Array<{ agent: string; reason: string }> = []
    const needed = new Map<string, Saved>()
    for (const spec of specs) {
      const uses: Saved[] = []
      let reason: string | undefined
      for (const tool of spec.tools) {
        const id = integrationOf(tool)
        const found = saved.get(id)
        if (!found) {
          reason = `no API integration "${id}" is saved: add it in the console under APIs`
          break
        }
        const definition = yield* decodeIntegration(definitionOf(found)).pipe(Effect.option)
        if (definition._tag === "None") reason = `the saved integration "${id}" cannot be served`
        else if (!definition.value.tools.some((t) => t.name === tool)) {
          reason = `the integration "${id}" does not offer ${tool}`
        } else uses.push(found)
        if (reason) break
      }
      if (reason) {
        skipped.push({ agent: spec.id, reason })
        continue
      }
      ready.push(spec)
      for (const i of uses) needed.set(i.id, i)
    }
    return { ready, skipped, needed: [...needed.values()] }
  })

/** Changes exactly when what is served would: the agents that can be served and the integrations behind them. */
export const versionOf = (p: { ready: ReadonlyArray<AgentSpec>; needed: ReadonlyArray<Saved> }) =>
  canonicalHash({
    agents: p.ready.map(specHash).sort(),
    integrations: p.needed.map((i) => i.version).sort()
  })

const TOKEN_NAME = "rest-server-token"

/**
 * One integration's tools, served for as long as the scope lives. The set is fixed here; every call first checks that
 * the saved integration is still the same one, so deleting or replacing it stops its use at once.
 */
export const serveIntegration = (
  saved: Saved,
  o: ControlApi & { secrets: SecretStore; internalHosts: ReadonlySet<string> }
) =>
  Effect.gen(function*() {
    const definition: Integration = yield* decodeIntegration(definitionOf(saved))
    const current = Effect.gen(function*() {
      const found = (yield* savedIntegrations(o)).get(saved.id)
      if (!found || found.version !== saved.version) {
        return yield* Effect.fail(new IntegrationChanged({ id: saved.id }))
      }
      return found
    })
    // Read for every call, so a key the operator withdrew is not sent again.
    const key = Effect.gen(function*() {
      const now = yield* current
      if (!now.subscription || !now.keyPermitted) return undefined
      return Redacted.value(yield* requireSecret(o.secrets, now.subscription.secret))
    })

    const token = randomBytes(32).toString("base64url")
    const server = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => serveRest({ integration: definition, auth: { token }, internalHosts: o.internalHosts }),
        catch: (cause) => new IntegrationNotServed({ id: saved.id, cause })
      }),
      (s) => Effect.promise(() => s.close().catch(() => {}))
    )
    const catalog = yield* mcpCatalog({
      manifest: manifestOf(definition),
      connections: { [o.tenant]: { transport: "http", url: server.url, tokenSecret: TOKEN_NAME } },
      secrets: staticSecrets({ [TOKEN_NAME]: [token] }),
      ...(saved.subscription ? { callKey: () => key } : {})
    })

    const checked: ToolCatalog = Object.fromEntries(
      Object.entries(catalog).map(([name, entry]) => [name, {
        descriptor: entry.descriptor,
        impl: (args, ctx) =>
          current.pipe(
            Effect.mapError((e) =>
              new ToolFailed({
                tool: name,
                cause: e._tag === "IntegrationChanged" ? "integration_changed" : "control_api_unavailable"
              })
            ),
            Effect.andThen(entry.impl(args, ctx))
          )
      }])
    )
    return checked
  })
