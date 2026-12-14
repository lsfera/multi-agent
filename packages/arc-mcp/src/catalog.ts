import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-llm"
import { type Args, canonicalHash, type ToolDescriptor, ToolFailed } from "@agent-platform/arc-runtime"
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Data, Effect, Redacted, Semaphore } from "effect"
import type { Connection, ResultShape, ServedManifest, ServedTool } from "./manifest"
import { clientCredentials } from "./oauth"
import { IDEMPOTENCY_HEADER, KEY_HEADER } from "./rest/definition"

// An MCP server as catalog connectors. Startup verifies the server against the reviewed manifest and fails closed.
// A call returns only declared fields, and its failures carry a short code: never text from the server, because a
// failure can end up in Temporal history and logs.

/** Activities allow a tool call 5 seconds (workflow.ts), so a call, including a reconnect, gets less. */
const CALL_TIMEOUT_MS = 4000
const CONNECT_TIMEOUT_MS = 10_000
const MAX_RESULT_BYTES = 32 * 1024

export class McpSetupError extends Data.TaggedError("McpSetupError")<{
  readonly server: string
  readonly reason: string
}> {
  override get message() {
    return `${this.server}: ${this.reason}`
  }
}

export type CallFailure = "timeout" | "server_error" | "bad_result" | "unbound_tenant" | "disconnected" | "no_key"

const secretValue = (server: string, secrets: SecretStore, name: string) =>
  requireSecret(secrets, name).pipe(
    Effect.map(Redacted.value),
    Effect.mapError((e) => new McpSetupError({ server, reason: e.message }))
  )

const authFor = (server: string, connection: Connection & { transport: "http" }, secrets: SecretStore) =>
  Effect.gen(function*() {
    if (connection.oauth) {
      const { issuer, clientId, clientSecret } = connection.oauth
      return clientCredentials({ issuer, clientId, clientSecret: yield* secretValue(server, secrets, clientSecret) })
    }
    if (!connection.tokenSecret) return undefined
    const token = yield* secretValue(server, secrets, connection.tokenSecret)
    return { token: async () => token }
  })

const transportFor = (server: string, connection: Connection, secrets: SecretStore) =>
  Effect.gen(function*() {
    if (connection.transport === "http") {
      const authProvider = yield* authFor(server, connection, secrets)
      return new StreamableHTTPClientTransport(new URL(connection.url), authProvider ? { authProvider } : {})
    }
    const env: Record<string, string> = {}
    for (const [variable, name] of Object.entries(connection.env)) {
      env[variable] = yield* secretValue(server, secrets, name)
    }
    return new StdioClientTransport({ command: connection.command, args: [...connection.args], env, stderr: "ignore" })
  })

const close = (client: Client) => Effect.promise(() => client.close().catch(() => {}))

/** Connects without judging the server. `verify` is what decides whether it may be used. */
const connect = (server: string, connection: Connection, secrets: SecretStore) =>
  Effect.gen(function*() {
    const transport = yield* transportFor(server, connection, secrets)
    const client = new Client({ name: "agent-platform", version: "0.0.0" })
    yield* Effect.tryPromise({
      try: (signal) => client.connect(transport, { signal, timeout: CONNECT_TIMEOUT_MS }),
      catch: () => new McpSetupError({ server, reason: "cannot connect" })
    }).pipe(Effect.onError(() => close(client)))
    return client
  })

const listTools = (server: string, client: Client) =>
  Effect.tryPromise({
    try: async (signal) => (await client.listTools(undefined, { signal, timeout: CONNECT_TIMEOUT_MS })).tools,
    catch: () => new McpSetupError({ server, reason: "cannot list tools" })
  })

interface InputSchema {
  properties?: Record<string, { type?: unknown }>
  required?: readonly string[]
}

/** The manifest's parameters must be something the server accepts, and cover everything it requires. */
const parameterProblem = (tool: ServedTool, schema: InputSchema): string | undefined => {
  const properties = schema.properties ?? {}
  for (const [name, p] of Object.entries(tool.parameters)) {
    const type = properties[name]?.type
    if (type === undefined) return `parameter ${name} is not one the server takes`
    if ((type === "integer" ? "number" : type) !== p.type) return `parameter ${name} has another type on the server`
  }
  for (const name of schema.required ?? []) {
    const p = tool.parameters[name]
    if (!p || p.required === false) return `the server requires ${name}`
  }
  return undefined
}

const verify = (manifest: ServedManifest, client: Client) =>
  Effect.gen(function*() {
    const server = manifest.server.id
    const bad = (reason: string) => Effect.fail(new McpSetupError({ server, reason }))
    const info = client.getServerVersion()
    if (info?.name !== manifest.server.name) return yield* bad("server name differs from the manifest")
    if (info.version.split("+")[0] !== manifest.server.version) {
      return yield* bad("server version differs from the manifest")
    }
    const offered = new Map((yield* listTools(server, client)).map((t) => [t.name, t]))
    for (const tool of manifest.tools) {
      const remote = offered.get(tool.remoteName)
      if (!remote) return yield* bad(`tool ${tool.remoteName} is missing`)
      if (canonicalHash(remote.inputSchema) !== tool.inputSchemaDigest) {
        return yield* bad(`input schema of ${tool.remoteName} changed`)
      }
      const problem = parameterProblem(tool, remote.inputSchema as InputSchema)
      if (problem) return yield* bad(`${tool.remoteName}: ${problem}`)
    }
  })

/** What a server says about itself, for writing a manifest. With stdio this runs the server. */
export const inspectServer = (server: string, connection: Connection, secrets: SecretStore) =>
  Effect.acquireUseRelease(
    connect(server, connection, secrets),
    (client) =>
      Effect.map(listTools(server, client), (tools) => ({
        server: client.getServerVersion(),
        tools: tools.map((t) => ({
          name: t.name,
          inputSchema: t.inputSchema,
          inputSchemaDigest: canonicalHash(t.inputSchema)
        }))
      })),
    close
  )

export const decodeResult = (
  shape: ResultShape,
  result: { isError?: boolean | undefined; content?: ReadonlyArray<{ type: string; text?: string }> | undefined }
): Effect.Effect<Record<string, unknown>, CallFailure> => {
  if (result.isError) return Effect.fail("server_error")
  const texts: string[] = []
  let bytes = 0
  for (const block of result.content ?? []) {
    if (block.type !== "text" || typeof block.text !== "string") return Effect.fail("bad_result")
    bytes += Buffer.byteLength(block.text)
    texts.push(block.text)
  }
  if (bytes > MAX_RESULT_BYTES) return Effect.fail("bad_result")
  if (shape.kind === "text") return Effect.succeed({ text: texts.join("\n") })

  const rows: Record<string, unknown>[] = []
  for (const text of texts) {
    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      return Effect.fail("bad_result")
    }
    for (const row of Array.isArray(value) ? value : [value]) {
      if (row === null || typeof row !== "object" || Array.isArray(row)) return Effect.fail("bad_result")
      const out: Record<string, unknown> = {}
      for (const [name, field] of Object.entries(shape.fields)) {
        const v = (row as Record<string, unknown>)[name]
        if (v === undefined || v === null) {
          if (field.required !== false) return Effect.fail("bad_result")
        } else if (typeof v !== field.type) return Effect.fail("bad_result")
        else out[name] = v
      }
      rows.push(out)
    }
  }
  return Effect.succeed({ [shape.key]: rows })
}

/** One tenant's connection. A dropped one is opened and verified again on the next call. */
const session = (manifest: ServedManifest, connection: Connection, secrets: SecretStore) =>
  Effect.gen(function*() {
    const lock = yield* Semaphore.make(1)
    let current: Client | undefined
    const drop = Effect.suspend(() => {
      const client = current
      current = undefined
      return client ? close(client) : Effect.void
    })
    const open = Effect.gen(function*() {
      const client = yield* connect(manifest.server.id, connection, secrets)
      yield* verify(manifest, client).pipe(Effect.onError(() => close(client)))
      client.onclose = () => {
        if (current === client) current = undefined
      }
      current = client
      return client
    })
    const get = lock.withPermits(1)(Effect.suspend(() => current ? Effect.succeed(current) : open))
    yield* Effect.addFinalizer(() => drop)
    yield* get
    return { get, drop }
  })

type Session = Effect.Success<ReturnType<typeof session>>

const descriptorOf = (t: ServedTool): ToolDescriptor => ({
  name: t.name,
  description: t.description,
  sideEffect: t.sideEffect,
  classification: t.classification,
  capability: t.capability,
  parameters: t.parameters,
  ...(t.summaryFields ? { summaryFields: t.summaryFields } : {}),
  ...(t.amountField ? { amountField: t.amountField } : {}),
  // A write is only offered by our own server, which passes the call's key on to the API.
  ...(t.sideEffect === "write" ? { idempotent: true } : {})
})

/**
 * The manifest's tools as catalog entries, served by one installation per tenant. A tenant without one cannot call.
 * Connections live as long as the scope.
 */
export const mcpCatalog = (options: {
  manifest: ServedManifest
  connections: Readonly<Record<string, Connection>>
  secrets: SecretStore
  timeoutMs?: number
  /**
   * The API subscription key for one call, sent with that call only. When this is given and answers nothing, the call
   * is not made.
   */
  callKey?: (ctx: { tenant: string; jobId?: string | undefined }) => Effect.Effect<string | undefined, unknown>
}) =>
  Effect.gen(function*() {
    const { manifest, secrets } = options
    const timeout = Math.min(options.timeoutMs ?? CALL_TIMEOUT_MS, CALL_TIMEOUT_MS)
    const sessions = new Map<string, Session>()
    for (const [tenant, connection] of Object.entries(options.connections)) {
      sessions.set(tenant, yield* session(manifest, connection, secrets))
    }

    const call = (
      tool: ServedTool,
      { tenant, jobId, idempotencyKey }: { tenant: string; jobId?: string | undefined; idempotencyKey: string },
      args: Args
    ) =>
      Effect.gen(function*() {
        const s = sessions.get(tenant)
        if (!s) return yield* Effect.fail<CallFailure>("unbound_tenant")
        const key = options.callKey
          ? yield* options.callKey({ tenant, jobId }).pipe(Effect.mapError((): CallFailure => "no_key"))
          : undefined
        if (options.callKey && !key) return yield* Effect.fail<CallFailure>("no_key")
        const client = yield* s.get.pipe(Effect.mapError((): CallFailure => "disconnected"))
        const headers = {
          ...(key ? { [KEY_HEADER]: key } : {}),
          // The same on every retry of one call, so the API can tell a repeat from a second write.
          ...(tool.sideEffect === "write" ? { [IDEMPOTENCY_HEADER]: idempotencyKey } : {})
        }
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            client.callTool({ name: tool.remoteName, arguments: { ...args } }, { signal, timeout, headers }),
          catch: (e): CallFailure =>
            e instanceof ProtocolError
              ? "server_error"
              : e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout
              ? "timeout"
              : "disconnected"
        }).pipe(Effect.tapError((e) => e === "disconnected" ? s.drop : Effect.void))
        return yield* decodeResult(tool.result, result)
      }).pipe(Effect.timeoutOrElse({ duration: timeout, orElse: () => Effect.fail<CallFailure>("timeout") }))

    const catalog: Record<string, ToolCatalog[string]> = {}
    for (const tool of manifest.tools) {
      catalog[tool.name] = {
        descriptor: descriptorOf(tool),
        impl: (args, ctx) =>
          call(tool, ctx, args).pipe(
            Effect.mapError((cause) => new ToolFailed({ tool: tool.name, cause }))
          )
      }
    }
    return catalog satisfies ToolCatalog
  })

/** Joins catalogs. Two entries with one name are a mistake, never a silent override. */
export const mergeCatalogs = (base: ToolCatalog, extra: ToolCatalog) => {
  const clash = Object.keys(extra).find((name) => name in base)
  return clash
    ? Effect.fail(new McpSetupError({ server: "catalog", reason: `tool ${clash} is defined twice` }))
    : Effect.succeed<ToolCatalog>({ ...base, ...extra })
}
