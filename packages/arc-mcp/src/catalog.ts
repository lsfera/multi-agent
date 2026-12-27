import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-runtime"
import { type Args, canonicalHash, rowDecoder, type ToolDescriptor, ToolFailed } from "@agent-platform/arc-runtime"
import {
  Client,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  StreamableHTTPClientTransport
} from "@modelcontextprotocol/client"
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio"
import { Data, Effect, Redacted } from "effect"
import { connectionCell } from "./cell"
import type { Connection, ResultShape, ServedManifest, ServedTool } from "./manifest"
import { clientCredentials, clientOf } from "./oauth"
import { IDEMPOTENCY_HEADER, KEY_HEADER } from "./rest/definition"

// An MCP server as catalog connectors. Startup verifies the server against the reviewed manifest and fails closed.
// A call returns only declared fields, and its failures carry a short code: never text from the server, because a
// failure can end up in Temporal history and logs.

/** Activities allow a tool call 5 seconds (workflow.ts), so a call, including a reconnect, gets less. */
export const CALL_TIMEOUT_MS = 4000
const CONNECT_TIMEOUT_MS = 10_000
const MAX_RESULT_BYTES = 32 * 1024

export class McpSetupError extends Data.TaggedError("McpSetupError")<{
  readonly server: string
  readonly reason: string
  /** It gave no answer, which may pass, as with one that has only just begun. What it answered wrong will not. */
  readonly unanswered?: true
}> {
  override get message() {
    return `${this.server}: ${this.reason}`
  }
}

export type CallFailure =
  | "timeout"
  | "server_error"
  | "bad_result"
  | "unbound_tenant"
  | "disconnected"
  | "no_key"
  /** The ledger could not be asked, so nothing was sent. */
  | "no_ledger"
  /** This write was sent before and no answer is recorded: it may or may not have happened. */
  | "in_doubt"

/**
 * Where the platform remembers the writes of servers that cannot. `claim` is atomic: of two asking for one key, one
 * gets `claimed` and may send it.
 */
export interface WriteLedger {
  claim(w: { tenant: string; key: string; runId: string; tool: string }): Effect.Effect<
    { state: "claimed" } | { state: "done"; result: Record<string, unknown> } | { state: "pending" },
    unknown
  >
  done(w: { tenant: string; key: string; result: Record<string, unknown> }): Effect.Effect<void, unknown>
}

const secretValue = (server: string, secrets: SecretStore, name: string) =>
  requireSecret(secrets, name).pipe(
    Effect.map(Redacted.value),
    Effect.mapError((e) => new McpSetupError({ server, reason: e.message }))
  )

const authFor = (server: string, connection: Connection & { transport: "http" }, secrets: SecretStore) =>
  Effect.gen(function*() {
    if (connection.oauth) {
      const client = yield* clientOf(secrets, connection.oauth).pipe(
        Effect.mapError((e) => new McpSetupError({ server, reason: e.message }))
      )
      return clientCredentials(client)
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
      catch: () => new McpSetupError({ server, reason: "cannot connect", unanswered: true })
    }).pipe(Effect.onError(() => close(client)))
    return client
  })

const listTools = (server: string, client: Client) =>
  Effect.tryPromise({
    try: async (signal) => (await client.listTools(undefined, { signal, timeout: CONNECT_TIMEOUT_MS })).tools,
    catch: () => new McpSetupError({ server, reason: "cannot list tools", unanswered: true })
  })

interface InputSchema {
  properties?: Record<string, { type?: unknown; enum?: unknown; anyOf?: unknown }>
  required?: readonly string[]
}

/** The argument the platform fills with the call's key, when the server takes it that way. */
const keyArgument = (tool: ServedTool) =>
  typeof tool.idempotency === "object" && "argument" in tool.idempotency ? tool.idempotency.argument : undefined

/**
 * What leaves for one call: the model's arguments, the reviewed and the platform's own values over them, and the key
 * headers. Everything here is the same on every attempt of a call, the first included.
 */
export const outgoing = (tool: ServedTool, args: Args, server: string, taskId: string, idempotencyKey: string) => {
  const sent = { ...args, ...tool.fixed }
  // Of the task and what is sent, not of the step: the same write asked again later is still one write.
  const writeKey = canonicalHash({ taskId, server, tool: tool.remoteName, payload: sent })
  const argument = keyArgument(tool)
  const header = typeof tool.idempotency === "object" && "header" in tool.idempotency
    ? tool.idempotency.header
    : undefined
  return {
    writeKey,
    arguments: argument === undefined ? sent : { ...sent, [argument]: idempotencyKey },
    headers: {
      // The same on every retry of one call, so the API can tell a repeat from a second write.
      ...(tool.sideEffect === "write" ? { [IDEMPOTENCY_HEADER]: idempotencyKey } : {}),
      ...(header === undefined ? {} : { [header]: writeKey })
    }
  }
}

/**
 * The types a property takes: its own, or each alternative's when it is a choice (`anyOf`, as a repository given as
 * one name or a list of them). A parameter the manifest declares as one of them is accepted; a choice never widens what
 * the model is told, which is the manifest's.
 */
const typesOf = (property: { type?: unknown; anyOf?: unknown } | undefined): readonly unknown[] =>
  property === undefined
    ? []
    : property.type !== undefined
    ? [property.type]
    : Array.isArray(property.anyOf)
    ? property.anyOf.map((alternative: { type?: unknown }) => alternative?.type)
    : []

/** The manifest's parameters must be something the server accepts, and cover everything it requires. */
export const parameterProblem = (tool: ServedTool, schema: InputSchema): string | undefined => {
  const properties = schema.properties ?? {}
  const key = keyArgument(tool)
  if (key !== undefined && properties[key]?.type !== "string") {
    return `the server takes no string argument ${key} to hold the idempotency key`
  }
  for (const [name, p] of Object.entries(tool.parameters)) {
    const types = typesOf(properties[name]).filter((t) => t !== undefined)
    if (types.length === 0) return `parameter ${name} is not one the server takes`
    if (!types.some((type) => (type === "integer" ? "number" : type) === p.type)) {
      return `parameter ${name} has another type on the server`
    }
  }
  for (const [name, value] of Object.entries(tool.fixed ?? {})) {
    const property = properties[name]
    if (property?.type === undefined) return `fixed argument ${name} is not one the server takes`
    const fits = property.type === "integer" ? Number.isInteger(value) : typeof value === property.type
    if (!fits) return `fixed argument ${name} has another type on the server`
    if (Array.isArray(property.enum) && !property.enum.includes(value)) {
      return `fixed argument ${name} is not a value the server takes`
    }
  }
  for (const name of schema.required ?? []) {
    if (name === key || Object.hasOwn(tool.fixed ?? {}, name)) continue
    const p = Object.hasOwn(tool.parameters, name) ? tool.parameters[name] : undefined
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
          description: t.description,
          inputSchema: t.inputSchema,
          inputSchemaDigest: canonicalHash(t.inputSchema),
          outputSchema: t.outputSchema
        }))
      })),
    close
  )

/** What a server answered to one call, as it came. */
export interface RawAnswer {
  readonly isError?: boolean | undefined
  readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }> | undefined
}

/** The code is for a run, the reason for whoever writes the server: it may quote the server, so no run is given it. */
const readAnswer = (
  shape: ResultShape,
  result: RawAnswer
): Effect.Effect<Record<string, unknown>, { readonly code: CallFailure; readonly why: string }> => {
  const bad = (why: string) => Effect.fail({ code: "bad_result" as const, why })
  const texts: string[] = []
  let bytes = 0
  for (const block of result.content ?? []) {
    if (block.type !== "text" || typeof block.text !== "string") {
      return result.isError
        ? Effect.fail({ code: "server_error", why: "the call failed" })
        : bad(`it answered with a block of type ${block.type}, and only text is read`)
    }
    bytes += Buffer.byteLength(block.text)
    texts.push(block.text)
  }
  if (result.isError) return Effect.fail({ code: "server_error", why: texts.join("\n") || "the call failed" })
  if (bytes > MAX_RESULT_BYTES) {
    return bad(`the answer is ${Math.ceil(bytes / 1024)} KB, and at most ${MAX_RESULT_BYTES / 1024} KB is taken`)
  }
  if (shape.kind === "text") return Effect.succeed({ text: texts.join("\n") })

  const decodeRow = rowDecoder(shape.fields)
  return Effect.gen(function*() {
    const rows: Record<string, unknown>[] = []
    for (const text of texts) {
      const value = yield* Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => ({ code: "bad_result" as const, why: "the answer is not JSON, and rows were declared" })
      })
      for (const row of Array.isArray(value) ? value : [value]) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) {
          return yield* bad("a row of the answer is not an object with named fields")
        }
        rows.push(
          yield* decodeRow(row).pipe(
            Effect.mapError((e) => ({ code: "bad_result" as const, why: `not the declared fields: ${e.message}` }))
          )
        )
      }
    }
    return { [shape.key]: rows }
  })
}

export const decodeResult = (
  shape: ResultShape,
  result: RawAnswer
): Effect.Effect<Record<string, unknown>, CallFailure> => Effect.mapError(readAnswer(shape, result), (e) => e.code)

/** Why an answer is refused, or nothing when it is taken. It may quote the server: for its author, never for a run. */
export const answerProblem = (shape: ResultShape, result: RawAnswer): Effect.Effect<string | undefined> =>
  Effect.match(readAnswer(shape, result), { onFailure: (e) => e.why, onSuccess: () => undefined })

/**
 * One tenant's connection. A dropped one is opened and verified again on the next call. Opened at once unless `lazy`:
 * then at the first call, which fails like any call while the server cannot be reached or verified.
 */
const session = (manifest: ServedManifest, connection: Connection, secrets: SecretStore, lazy: boolean) =>
  Effect.gen(function*() {
    const cell = yield* connectionCell({
      open: (hungUp) =>
        Effect.gen(function*() {
          const client = yield* connect(manifest.server.id, connection, secrets)
          yield* verify(manifest, client).pipe(Effect.onError(() => close(client)))
          client.onclose = () => hungUp(client)
          return client
        }),
      close
    })
    if (!lazy) yield* cell.get
    return cell
  })

const descriptorOf = (t: ServedTool): ToolDescriptor => ({
  name: t.name,
  description: t.description,
  sideEffect: t.sideEffect,
  classification: t.classification,
  capability: t.capability,
  parameters: t.parameters,
  ...(t.summaryFields ? { summaryFields: t.summaryFields } : {}),
  ...(t.amountField ? { amountField: t.amountField } : {}),
  ...(t.timeoutSeconds === undefined ? {} : { timeoutMs: t.timeoutSeconds * 1000 }),
  ...(t.sideEffect !== "write" ? {} : t.idempotency === "none" ? { atMostOnce: true } : { idempotent: true })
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
  /**
   * Connect at the first call rather than now. A server that is down then fails its calls, not the catalog: for a
   * server run by someone else, which may be down when a worker starts. The same checks run when it connects.
   */
  lazy?: boolean
  /** For writes declared `ledger`. Without one they are not made. */
  ledger?: WriteLedger
  /** Told what the server said to each call, as it came. For whoever checks a server they write: no worker sets it. */
  onAnswer?: (answer: RawAnswer) => void
}) =>
  Effect.gen(function*() {
    const { manifest, secrets } = options
    const usual = Math.min(options.timeoutMs ?? CALL_TIMEOUT_MS, CALL_TIMEOUT_MS)
    const timeoutOf = (tool: ServedTool) => tool.timeoutSeconds === undefined ? usual : tool.timeoutSeconds * 1000
    const sessions = new Map(
      yield* Effect.forEach(
        Object.entries(options.connections),
        ([tenant, connection]) =>
          Effect.map(session(manifest, connection, secrets, options.lazy ?? false), (s) => [tenant, s] as const),
        { concurrency: "unbounded" }
      )
    )

    const call = (
      tool: ServedTool,
      { tenant, jobId, runId, taskId, idempotencyKey }: {
        tenant: string
        jobId?: string | undefined
        runId: string
        taskId?: string | undefined
        idempotencyKey: string
      },
      args: Args
    ) =>
      Effect.gen(function*() {
        const timeout = timeoutOf(tool)
        const s = sessions.get(tenant)
        if (!s) return yield* Effect.fail<CallFailure>("unbound_tenant")
        const key = options.callKey
          ? yield* options.callKey({ tenant, jobId }).pipe(Effect.mapError((): CallFailure => "no_key"))
          : undefined
        if (options.callKey && !key) return yield* Effect.fail<CallFailure>("no_key")
        const client = yield* s.get.pipe(Effect.mapError((): CallFailure => "disconnected"))
        const request = outgoing(tool, args, manifest.server.id, taskId ?? runId, idempotencyKey)
        const headers = { ...request.headers, ...(key ? { [KEY_HEADER]: key } : {}) }
        const ledger = tool.idempotency === "ledger" ? options.ledger : undefined
        if (tool.idempotency === "ledger") {
          if (!ledger) return yield* Effect.fail<CallFailure>("no_ledger")
          const claim = yield* ledger.claim({ tenant, key: request.writeKey, runId, tool: tool.name }).pipe(
            Effect.mapError((): CallFailure => "no_ledger")
          )
          // Nothing is sent: the model is told it was made before, not made again.
          if (claim.state === "done") return { ...claim.result, already_done: true }
          if (claim.state === "pending") return yield* Effect.fail<CallFailure>("in_doubt")
        }
        const result = yield* Effect.tryPromise({
          try: (signal) =>
            client.callTool(
              {
                name: tool.remoteName,
                arguments: request.arguments
              },
              { signal, timeout, headers }
            ),
          catch: (e): CallFailure =>
            e instanceof ProtocolError
              ? "server_error"
              : e instanceof SdkError && e.code === SdkErrorCode.RequestTimeout
              ? "timeout"
              : "disconnected"
        }).pipe(Effect.tapError((e) => e === "disconnected" ? s.drop(client) : Effect.void))
        options.onAnswer?.(result)
        const decoded = yield* decodeResult(tool.result, result)
        // Made, whether or not this is heard: a write left unrecorded is in doubt for a repeat, never sent again.
        if (ledger) yield* ledger.done({ tenant, key: request.writeKey, result: decoded }).pipe(Effect.ignore)
        return decoded
      }).pipe(
        Effect.timeoutOrElse({ duration: timeoutOf(tool), orElse: () => Effect.fail<CallFailure>("timeout") })
      )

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
  const clash = Object.keys(extra).find((name) => Object.hasOwn(base, name))
  return clash
    ? Effect.fail(new McpSetupError({ server: "catalog", reason: `tool ${clash} is defined twice` }))
    : Effect.succeed<ToolCatalog>({ ...base, ...extra })
}
