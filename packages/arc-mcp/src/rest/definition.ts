import { canonicalHash, ClassificationSchema } from "@agent-platform/arc-runtime"
import { Effect, Schema } from "effect"
import { type Manifest, Slug } from "../manifest"
import { type ApiDocument, InvalidOpenApi } from "./openapi"

// What an administrator decided about one API integration. It is all the REST server reads: the OpenAPI document is not
// consulted again, so nothing reaches an agent that was not chosen here. The same data yields the manifest the platform
// checks the server against.

/** The header a caller of our server puts the API's subscription key in, on each call. */
export const KEY_HEADER = "x-integration-key"

/** A header name, except the ones that would change the request itself. */
const HeaderName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,60}$/),
  Schema.makeFilter((h) =>
    ["host", "content-length", "transfer-encoding", "connection", "cookie", "upgrade"].includes(h.toLowerCase())
      ? "this header cannot carry a key"
      : undefined
  )
)

const ParameterSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  in: Schema.Literals(["path", "query"]),
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  required: Schema.Boolean,
  enum: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String)
})

const ToolSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  operationId: Schema.NonEmptyString,
  path: Schema.String.check(Schema.isPattern(/^\/[^?#\\]*$/)),
  description: Schema.NonEmptyString,
  classification: ClassificationSchema,
  capability: Schema.NonEmptyString,
  parameters: Schema.Array(ParameterSchema)
})

export const IntegrationSchema = Schema.Struct({
  id: Slug,
  baseUrl: Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s?#]+$/)),
  /** Absent: the API takes no key. */
  subscription: Schema.optional(Schema.Struct({ header: HeaderName })),
  tools: Schema.Array(ToolSchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter((tools) =>
      new Set(tools.map((t) => t.name)).size === tools.length ? undefined : "two tools share a name"
    )
  )
})
export type Integration = typeof IntegrationSchema.Type
export type IntegrationTool = typeof ToolSchema.Type

export const decodeIntegration = (raw: unknown) =>
  Schema.decodeUnknownEffect(IntegrationSchema)(raw, { onExcessProperty: "error" }).pipe(
    Effect.mapError((e) => new InvalidOpenApi({ reason: `invalid integration: ${e.message}` }))
  )

/** A first draft from chosen operations: the administrator edits descriptions and sensitivity before publishing. */
export const draftTools = (
  id: string,
  api: ApiDocument,
  operationIds: readonly string[]
): IntegrationTool[] =>
  api.operations.filter((o) => operationIds.includes(o.id)).map((o) => ({
    name: `${id}.${o.id.replace(/[^A-Za-z0-9_-]+/g, "_")}`.slice(0, 60),
    operationId: o.id,
    path: o.path,
    description: o.summary || `${o.method} ${o.path}`,
    // Not knowable from the document, so the careful one: an administrator lowers it on purpose.
    classification: "confidential",
    capability: `${id}.read`,
    parameters: o.parameters.map((p) => ({ ...p }))
  }))

/** What the server publishes for a tool, and therefore what the manifest's digest is taken from. */
export const inputSchemaOf = (tool: IntegrationTool) => ({
  type: "object" as const,
  properties: Object.fromEntries(tool.parameters.map((p) => [p.name, {
    type: p.type === "integer" ? "number" : p.type,
    ...(p.enum ? { enum: [...p.enum] } : {}),
    ...(p.description ? { description: p.description } : {})
  }])),
  required: tool.parameters.filter((p) => p.required).map((p) => p.name)
})

export const SERVER_VERSION = "1.0.0"

export const manifestOf = (integration: Integration): Manifest => ({
  server: { id: integration.id, name: integration.id, version: SERVER_VERSION },
  tools: integration.tools.map((t) => ({
    name: t.name,
    remoteName: t.name,
    inputSchemaDigest: canonicalHash(inputSchemaOf(t)),
    description: t.description,
    sideEffect: "read" as const,
    classification: t.classification,
    capability: t.capability,
    parameters: Object.fromEntries(t.parameters.map((p) => [p.name, {
      type: p.type === "integer" ? "number" as const : p.type,
      ...(p.required ? {} : { required: false }),
      ...(p.description ? { description: p.description } : {}),
      ...(p.enum ? { enum: p.enum } : {})
    }])),
    result: { kind: "text" as const }
  }))
})
