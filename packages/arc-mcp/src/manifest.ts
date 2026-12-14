import { SecretName } from "@agent-platform/arc-config"
import { ClassificationSchema, ParamSpecSchema } from "@agent-platform/arc-runtime"
import { Schema } from "effect"

// The trust boundary for an MCP server. The manifest is reviewed in git and is the only source of what an agent may see:
// descriptions and policy attributes are ours, never the server's. It says nothing about where the server runs
// (see Connection), so the same manifest serves every tenant's installation.

export const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))
const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/))

const FieldSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  required: Schema.optional(Schema.Boolean)
})

/** How a tool result is decoded. Anything not declared here never reaches the agent. */
export const ResultSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("text") }),
  /** Each text block is a JSON object (or an array of them); the rows come back under `key`. */
  Schema.Struct({
    kind: Schema.Literal("rows"),
    key: Schema.NonEmptyString,
    fields: Schema.Record(Schema.String, FieldSchema)
  })
])

export const McpToolSchema = Schema.Struct({
  /** Name in our catalog, the one a spec lists. */
  name: ToolName,
  remoteName: Schema.NonEmptyString,
  /** canonicalHash of the server's input schema. A change on the server side fails startup. */
  inputSchemaDigest: Schema.String.check(Schema.isPattern(/^sha256:[a-f0-9]{64}$/)),
  description: Schema.NonEmptyString,
  /** Writes are not supported here: MCP has no standard way to hand a server the idempotency key. */
  sideEffect: Schema.Literals(["none", "read"]),
  classification: ClassificationSchema,
  capability: Schema.NonEmptyString,
  parameters: Schema.Record(Schema.String, ParamSpecSchema),
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  result: ResultSchema
})

export const ManifestSchema = Schema.Struct({
  /** `name` and `version` must equal what the server says about itself (build metadata after `+` is ignored). */
  server: Schema.Struct({ id: Slug, name: Schema.NonEmptyString, version: Schema.NonEmptyString }),
  tools: Schema.Array(McpToolSchema).check(Schema.isMinLength(1))
})

export type Manifest = typeof ManifestSchema.Type
export type McpTool = typeof McpToolSchema.Type

/**
 * What a connector is built from. Our own server over an API may also offer a tool that changes something: it is handed
 * the idempotency key with each call, which MCP gives no standard way to do with a server we did not write. A manifest
 * reviewed in git cannot ask for it.
 */
export type ServedTool = Omit<McpTool, "sideEffect"> & {
  sideEffect: McpTool["sideEffect"] | "write"
  amountField?: string
}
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
      clientSecret: SecretName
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
