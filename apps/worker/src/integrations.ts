import { requireSecret, type SecretStore, staticSecrets } from "@agent-platform/arc-config"
import {
  decodeIntegration,
  guarded,
  type Integration,
  isWrite,
  manifestOf,
  mcpCatalog,
  type RawAnswer,
  serveRest
} from "@agent-platform/arc-mcp"
import { type TriedOperation, TryFailureSchema, type TryOperation } from "@agent-platform/contracts"
import { fetchIntegrations } from "@agent-platform/control-client"
import { Data, Effect, Redacted, Result, Schema } from "effect"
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
export type Saved = Effect.Success<ReturnType<typeof fetchIntegrations>>[number]

/** What the server is built from. Its hash tells whether the saved integration is still the one being served. */
export const definitionOf = (i: Saved) => ({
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

const TOKEN_NAME = "rest-server-token"

export type ServeOptions = ControlApi & { secrets: SecretStore; internalHosts: ReadonlySet<string> }

/**
 * One integration's tools, served for as long as the scope lives. The set is fixed here; every call first checks that
 * the saved integration is still the same one, so deleting or replacing it stops its use at once.
 */
export const serveIntegration = (
  saved: Saved,
  o: ServeOptions & { readonly onAnswer?: (answer: RawAnswer) => void }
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
      ...(saved.subscription ? { callKey: () => key } : {}),
      ...(o.onAnswer ? { onAnswer: o.onAnswer } : {})
    })

    return guarded(
      catalog,
      () =>
        Effect.mapError(
          current,
          (e) => e._tag === "IntegrationChanged" ? "integration_changed" : "control_api_unavailable"
        )
    )
  })

const isFailure = Schema.is(TryFailureSchema)

/** Why a call failed, in the words of whoever made it: the reason, and the status when the API refused it. */
const failure = (why: string): TriedOperation => {
  const [reason, status] = why.split(" ")
  return {
    ok: false,
    reason: isFailure(reason) ? reason : "failed",
    ...(status !== undefined && /^\d{3}$/.test(status) ? { status: Number(status) } : {})
  }
}
const textOf = (answer: RawAnswer | undefined) => answer?.content?.map((c) => c.text ?? "").join("\n") ?? ""

/**
 * A person's test call of one read of a saved API, made as an agent's is: through the integration's own server, with the
 * key it is given, to where this worker may go. Nothing asks policy or a person first, so it makes no other call.
 */
export const tryOperation = (o: ServeOptions) => (call: TryOperation): Effect.Effect<TriedOperation> =>
  Effect.gen(function*() {
    const saved = (yield* savedIntegrations(o)).get(call.integration)
    if (!saved || call.tenant !== o.tenant || saved.version !== call.version) return failure("changed")
    const { tools } = yield* decodeIntegration(definitionOf(saved))
    const tool = tools.find((t) => t.name === call.tool)
    if (!tool || isWrite(tool.method)) return failure("failed")
    let said: RawAnswer | undefined
    const catalog = yield* serveIntegration(saved, { ...o, onAnswer: (answer) => (said = answer) })
    const id = `try:${call.tool}`
    const made = yield* Effect.result(
      catalog[tool.name]!.impl(call.args, { runId: id, tenant: o.tenant, idempotencyKey: id })
    )
    if (Result.isSuccess(made)) return { ok: true as const, answer: textOf(said) }
    return failure(said?.isError ? textOf(said) : String(made.failure.cause))
  }).pipe(
    Effect.scoped,
    Effect.catch((e) => Effect.as(Effect.logWarning(`${call.tool} could not be tried: ${e._tag}`), failure("failed")))
  )
