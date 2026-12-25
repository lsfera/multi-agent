import { SecretName } from "@agent-platform/arc-config"
import { ClassificationSchema, ParamSpecSchema, ResultFieldSchema } from "@agent-platform/arc-runtime"
import { Schema } from "effect"

// The trust boundary for an MCP server. The manifest is reviewed in git and is the only source of what an agent may see:
// descriptions and policy attributes are ours, never the server's. It says nothing about where the server runs
// (see Connection), so the same manifest serves every tenant's installation.

/** The `u` is what puts a pattern in the published formats: Effect writes no other into JSON Schema. */
export const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/u))
const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/))

/** How a tool result is decoded. Anything not declared here never reaches the agent. */
export const ResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text") }),
  /** Each text block is a JSON object (or an array of them); the rows come back under `key`. */
  Schema.Struct({
    kind: Schema.Literal("rows"),
    key: Schema.NonEmptyString,
    fields: Schema.Record(Schema.String, ResultFieldSchema)
  })
])

/**
 * How a repeated write is handled, which MCP gives no standard way to say. `argument`: the server takes a key in that
 * argument and does the work once per key; the platform fills it, and the model never sees it. `none`: the server cannot
 * tell a repeat from a new write, so the platform calls it at most once and leaves a doubtful one to a person.
 * `header`: the server hands that HTTP header to its API, which does the work once per key; the platform derives the key
 * from the run and what is sent, so asking for the same write again in one run is the same write. Declare it only once
 * a repeated call has been seen to do the work once: a server that ignores the header would be retried into two writes.
 * `ledger`: the server cannot tell a repeat, so the platform does: it claims the write before sending it and keeps the
 * answer. A repeat gets that answer and nothing is sent; one whose answer never came is left to a person.
 */
export const IdempotencySchema = Schema.Union([
  Schema.Literal("none"),
  Schema.Literal("ledger"),
  Schema.Struct({ argument: Schema.NonEmptyString }),
  Schema.Struct({ header: Schema.Literal("Idempotency-Key") })
])

/** A value the reviewer sets for an argument of the server's. */
const FixedValue = Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])

export const McpToolSchema = Schema.Struct({
  /** Name in our catalog, the one a spec lists. */
  name: ToolName,
  remoteName: Schema.NonEmptyString,
  /** canonicalHash of the server's input schema. A change on the server side fails startup. */
  inputSchemaDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  description: Schema.NonEmptyString,
  sideEffect: Schema.Literals(["none", "read", "write"]),
  /** Required for a write, and only for one. */
  idempotency: Schema.optional(IdempotencySchema),
  /** The parameter holding the money or quantity that policy and approvals look at. */
  amountField: Schema.optional(Schema.NonEmptyString),
  classification: ClassificationSchema,
  capability: Schema.NonEmptyString,
  parameters: Schema.Record(Schema.String, ParamSpecSchema),
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  /** Sent with every call as written here. The model is not told of them and cannot change them. */
  fixed: Schema.optional(Schema.Record(Schema.String, FixedValue)),
  /**
   * How long one call may take, for a read of a server slower than the usual 4 seconds. A write keeps the usual time.
   */
  timeoutSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(30))),
  result: ResultSchema
}).check(Schema.makeFilter((t) => {
  // As the registry holds every tool to: found when the entry is read, not when a worker registers its agents.
  if (t.amountField !== undefined) {
    if (t.parameters[t.amountField]?.type !== "number") return `${t.name}: amountField names a number parameter`
    if (!t.summaryFields?.includes(t.amountField)) return `${t.name}: amountField must be in summaryFields`
  }
  const twice = Object.keys(t.fixed ?? {}).find((name) =>
    Object.hasOwn(t.parameters, name) ||
    (typeof t.idempotency === "object" && "argument" in t.idempotency && t.idempotency.argument === name)
  )
  if (twice !== undefined) return `${t.name}: ${twice} is fixed, so it is neither a parameter nor the key`
  if (t.sideEffect === "write" && t.timeoutSeconds !== undefined) return `${t.name}: only a read may take longer`
  if (t.sideEffect !== "write") {
    return t.idempotency === undefined ? undefined : `${t.name}: only a write says how a repeat is handled`
  }
  if (t.idempotency === undefined) return `${t.name}: a write must say how a repeat is handled (idempotency)`
  if (
    typeof t.idempotency === "object" && "argument" in t.idempotency &&
    Object.hasOwn(t.parameters, t.idempotency.argument)
  ) {
    return `${t.name}: ${t.idempotency.argument} is filled by the platform, so it is not a parameter`
  }
  return undefined
}))

export const ManifestSchema = Schema.Struct({
  /** `name` and `version` must equal what the server says about itself (build metadata after `+` is ignored). */
  server: Schema.Struct({ id: Slug, name: Schema.NonEmptyString, version: Schema.NonEmptyString }),
  tools: Schema.Array(McpToolSchema).check(Schema.isMinLength(1))
})

export type Manifest = typeof ManifestSchema.Type
export type McpTool = typeof McpToolSchema.Type

/**
 * What a connector is built from. A write of our own server over an API says nothing about repeats: that server is
 * handed the idempotency key in a header with each call. A write of a catalog server always says (the manifest).
 */
export type ServedTool = McpTool
export type ServedManifest = Omit<Manifest, "tools"> & { tools: ReadonlyArray<ServedTool> }
export type ResultShape = typeof ResultSchema.Type

/** Where a tenant's installation of a server is. Comes from the deployment, not from the manifest. */
export const ConnectionSchema = Schema.Union([
  Schema.Struct({
    transport: Schema.Literal("http"),
    url: Schema.NonEmptyString,
    /** Secret name of a fixed bearer token, when the server wants one. */
    tokenSecret: Schema.optional(SecretName),
    /** Or tokens from an OIDC issuer, renewed as they run out. Takes precedence over `tokenSecret`. */
    oauth: Schema.optional(Schema.Struct({
      issuer: Schema.NonEmptyString,
      clientId: Schema.NonEmptyString,
      clientSecret: SecretName,
      /** What has that name is the tenant's, and the client's own secret is made from it (`clientSecretFrom`). */
      made: Schema.optional(Schema.Literal(true))
    }))
  }),
  Schema.Struct({
    transport: Schema.Literal("stdio"),
    command: Schema.NonEmptyString,
    args: Schema.Array(Schema.String),
    /** Variable name to secret name. The child gets these and the SDK's safe defaults, never our environment. */
    env: Schema.Record(Schema.String, SecretName)
  })
])
export type Connection = typeof ConnectionSchema.Type
