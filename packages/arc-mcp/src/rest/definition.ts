import { canonicalHash, ClassificationSchema } from "@agent-platform/arc-runtime"
import { Effect, Schema } from "effect"
import { type ServedManifest, Slug } from "../manifest"
import { type ApiDocument, InvalidOpenApi } from "./openapi"

// What an administrator decided about one API integration. It is all the REST server reads: the OpenAPI document is not
// consulted again, so nothing reaches an agent that was not chosen here. The same data yields the manifest the platform
// checks the server against.

/** The header a caller of our server puts the API's subscription key in, on each call. */
export const KEY_HEADER = "x-integration-key"

/** The header a caller of our server puts a write's idempotency key in; the API gets it as `Idempotency-Key`. */
export const IDEMPOTENCY_HEADER = "x-idempotency-key"

/** A header name, except the ones that would change the request itself. */
const HeaderName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9-]{1,60}$/),
  Schema.makeFilter((h) =>
    [
        "host",
        "content-length",
        "content-type",
        "transfer-encoding",
        "connection",
        "cookie",
        "upgrade",
        "idempotency-key"
      ]
        .includes(h.toLowerCase())
      ? "this header cannot carry a key"
      : undefined
  )
)

const ParameterSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  in: Schema.Literals(["path", "query", "body"]),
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
  parameters: Schema.Array(ParameterSchema),
  /** Absent: GET. A POST changes something: it is a write, and policy asks a person before each call. */
  method: Schema.optional(Schema.Literals(["GET", "POST"])),
  /** The parameter holding the money at stake, which policy limits and approvers see. */
  amountParam: Schema.optional(Schema.String)
}).check(
  Schema.makeFilter((t) =>
    t.method !== "POST" && t.parameters.some((p) => p.in === "body") ? "only a POST has a body" : undefined
  ),
  Schema.makeFilter((t) => {
    if (t.amountParam === undefined) return undefined
    const found = t.parameters.find((p) => p.name === t.amountParam)
    // Required, so no call can leave it out and be taken for one that costs nothing.
    return t.method === "POST" && found?.required && (found.type === "number" || found.type === "integer")
      ? undefined
      : "the amount must be a required number a POST is given"
  })
)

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
    capability: `${id}.${o.method === "POST" ? "write" : "read"}`,
    parameters: o.parameters.map((p) => ({ ...p })),
    ...(o.method === "POST" ? { method: "POST" as const } : {})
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

/**
 * What of a write's arguments an approver and a run's summary show: the amount and ids, never the rest, which can be
 * about a person.
 */
const summaryFields = (t: IntegrationTool) =>
  t.parameters.filter((p) => p.name === t.amountParam || /(^id|Id|_id)$/.test(p.name)).map((p) => p.name)

export const manifestOf = (integration: Integration): ServedManifest => ({
  server: { id: integration.id, name: integration.id, version: SERVER_VERSION },
  tools: integration.tools.map((t) => ({
    name: t.name,
    remoteName: t.name,
    inputSchemaDigest: canonicalHash(inputSchemaOf(t)),
    description: t.description,
    sideEffect: t.method === "POST" ? "write" as const : "read" as const,
    ...(t.method === "POST" ? { summaryFields: summaryFields(t) } : {}),
    ...(t.amountParam ? { amountField: t.amountParam } : {}),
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
