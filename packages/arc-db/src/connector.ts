import type { SecretStore } from "@agent-platform/arc-config"
import type { ToolCatalog } from "@agent-platform/arc-runtime"
import { type Args, rowDecoder, ToolFailed } from "@agent-platform/arc-runtime"
import { Effect, Redacted } from "effect"
import pg from "pg"
import type { Query, Source } from "./source"

// A source's queries as catalog entries. Every call asks which login applies to the run's tenant and job, opens a
// connection with it, runs one reviewed query in a read-only transaction and closes. What the login may read is decided
// by the database. Failures carry a short code: never text from the server, and never the connection string.

const CONNECT_MS = 2000
/** Enforced by the database, so a slow query stops there and not only for the caller. */
const STATEMENT_MS = 3000
/** Activities allow a tool call 5 seconds (workflow.ts). */
const CALL_MS = 4500
const MAX_ROWS = 50
const MAX_RESULT_BYTES = 32 * 1024

export type DbFailure =
  | "no_login"
  | "login_unavailable"
  | "insecure_connection"
  | "connect_failed"
  | "not_permitted"
  | "timeout"
  | "query_failed"
  | "bad_result"
  | "too_large"

/**
 * Only a verified TLS connection, unless the deployment says its network needs none. An unparseable string is refused
 * too.
 */
export const isSecureConnection = (url: string) => {
  try {
    const u = new URL(url)
    return (u.protocol === "postgres:" || u.protocol === "postgresql:") &&
      u.searchParams.get("sslmode") === "verify-full" && !u.searchParams.has("ssl")
  } catch {
    return false
  }
}

const failureOf = (e: unknown): DbFailure => {
  const code = (e as { code?: unknown }).code
  // insufficient_privilege, query_canceled
  return code === "42501" ? "not_permitted" : code === "57014" ? "timeout" : "query_failed"
}

/** A connection that could not be made is a result, so that nothing is thrown but real errors. */
type Outcome = { rows: Record<string, unknown>[] } | { failed: DbFailure }

const run = (url: string, query: Query, args: Args) =>
  Effect.tryPromise({
    try: async (signal): Promise<Outcome> => {
      const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: CONNECT_MS })
      client.on("error", () => {})
      const close = () => client.end().catch(() => {})
      signal.addEventListener("abort", () => void close(), { once: true })
      try {
        const connected = await client.connect().then(() => true, () => false)
        if (!connected) return { failed: "connect_failed" }
        // Never committed: closing the connection rolls it back.
        await client.query("BEGIN READ ONLY")
        await client.query(`SET LOCAL statement_timeout = ${STATEMENT_MS}`)
        // The extended protocol takes one statement only.
        const config = {
          text: `SELECT * FROM (${query.sql}\n) AS q LIMIT ${MAX_ROWS + 1}`,
          values: query.args.map((name) => Object.hasOwn(args, name) ? args[name] ?? null : null),
          queryMode: "extended"
        }
        return { rows: (await client.query<Record<string, unknown>>(config)).rows }
      } finally {
        await close()
      }
    },
    catch: failureOf
  }).pipe(Effect.flatMap((o) => "failed" in o ? Effect.fail(o.failed) : Effect.succeed(o.rows)))

/** Only the declared columns leave, with the declared types. */
export const decodeRows = (
  result: Query["result"],
  rows: ReadonlyArray<Record<string, unknown>>
): Effect.Effect<Record<string, unknown>, DbFailure> => {
  const decodeRow = rowDecoder(result.fields)
  return Effect.gen(function*() {
    const out = yield* Effect.forEach(
      rows.slice(0, MAX_ROWS),
      (row) => decodeRow(row).pipe(Effect.mapError((): DbFailure => "bad_result"))
    )
    const value = { [result.key]: out, ...(rows.length > MAX_ROWS ? { truncated: true } : {}) }
    if (Buffer.byteLength(JSON.stringify(value)) > MAX_RESULT_BYTES) return yield* Effect.fail<DbFailure>("too_large")
    return value
  })
}

export interface DbCatalogOptions {
  source: Source
  /** The secret NAME of the login for this tenant and job; undefined when none applies. See `resolveBinding`. */
  loginFor: (q: { tenant: string; jobId?: string | undefined }) => Effect.Effect<string | undefined, unknown>
  /** Holds the connection strings. Read on every call, so a rotated one is used at once. */
  secrets: SecretStore
  /** For a local stand-in without TLS. Off unless the deployment says otherwise. */
  allowPlaintext?: boolean
}

export const dbCatalog = (options: DbCatalogOptions): ToolCatalog => {
  const call = (query: Query, args: Args, ctx: { tenant: string; jobId?: string | undefined }) =>
    Effect.gen(function*() {
      const fail = (code: DbFailure) => Effect.fail(code)
      const name = yield* options.loginFor({ tenant: ctx.tenant, jobId: ctx.jobId }).pipe(
        Effect.mapError((): DbFailure => "login_unavailable")
      )
      if (!name) return yield* fail("no_login")
      const [secret] = yield* options.secrets.get(name).pipe(Effect.mapError((): DbFailure => "login_unavailable"))
      if (!secret) return yield* fail("no_login")
      const url = Redacted.value(secret)
      if (!options.allowPlaintext && !isSecureConnection(url)) return yield* fail("insecure_connection")
      // The name of the login, never its value.
      yield* Effect.annotateCurrentSpan({ "arc.db.source": options.source.id, "arc.db.login": name })
      yield* Effect.logInfo("database query").pipe(Effect.annotateLogs({ source: options.source.id, login: name }))
      return yield* decodeRows(query.result, yield* run(url, query, args))
    }).pipe(Effect.timeoutOrElse({ duration: CALL_MS, orElse: () => Effect.fail<DbFailure>("timeout") }))

  return Object.fromEntries(options.source.queries.map((query) => [query.name, {
    descriptor: {
      name: query.name,
      description: query.description,
      sideEffect: "read" as const,
      classification: query.classification,
      capability: query.capability,
      parameters: query.parameters,
      ...(query.summaryFields ? { summaryFields: query.summaryFields } : {})
    },
    impl: (args, ctx) =>
      call(query, args, ctx).pipe(Effect.mapError((cause) => new ToolFailed({ tool: query.name, cause })))
  }]))
}
