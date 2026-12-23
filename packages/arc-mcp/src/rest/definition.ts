import { canonicalHash, ClassificationSchema } from "@agent-platform/arc-runtime"
import { Effect, Schema } from "effect"
import { type ServedManifest, Slug } from "../manifest"
import { type ApiDocument, type BodyField, InvalidOpenApi, type Operation } from "./openapi"
import { ANSWER_PATH, nest, type Scalar, segmentsOf } from "./request"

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

const FieldPath = Schema.String.check(
  Schema.makeFilter((p) => segmentsOf(p) ? undefined : "not a field: names and list positions, as a[0][b]")
)

/** Sent multiplied by this, as a whole number: an amount the model and policy see in units, which the API takes in cents. */
const ScaleSchema = Schema.Literals([10, 100, 1000])

const ParameterSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  in: Schema.Literals(["path", "query", "body"]),
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  required: Schema.Boolean,
  enum: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String),
  /** For a body value: where it goes in the body. Absent: a field of the parameter's name. */
  field: Schema.optional(FieldPath),
  scale: Schema.optional(ScaleSchema)
}).check(
  Schema.makeFilter((p) => p.field !== undefined && p.in !== "body" ? "only a body value goes to a field" : undefined),
  Schema.makeFilter((p) => p.scale !== undefined && p.type !== "number" ? "only a number is scaled" : undefined)
)

/** A value the administrator fixed: sent on every call, and never offered to the model. */
const FixedSchema = Schema.Struct({
  in: Schema.Literals(["query", "body"]),
  field: FieldPath,
  value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
})

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const
export type Method = typeof METHODS[number]
const HAS_BODY: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH"])
/** Anything but a GET changes something: it is a write, and policy asks a person before each call. */
export const isWrite = (method: Method | undefined) => method !== undefined && method !== "GET"

const ToolSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  operationId: Schema.NonEmptyString,
  path: Schema.String.check(Schema.isPattern(/^\/[^?#\\]*$/)),
  description: Schema.NonEmptyString,
  classification: ClassificationSchema,
  capability: Schema.NonEmptyString,
  parameters: Schema.Array(ParameterSchema),
  /** Absent: GET. */
  method: Schema.optional(Schema.Literals(METHODS)),
  /** The parameter holding the money at stake, which policy limits and approvers see. */
  amountParam: Schema.optional(Schema.String),
  /** Absent: a JSON body. `form`: form encoded, as Stripe takes it. */
  encoding: Schema.optional(Schema.Literal("form")),
  fixed: Schema.optional(Schema.Array(FixedSchema).check(Schema.isMaxLength(40))),
  /** The fields of the answer the model is given. Absent: the whole answer. */
  keep: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isPattern(ANSWER_PATH))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(20)
    )
  )
}).check(
  Schema.makeFilter((t) =>
    !HAS_BODY.has(t.method ?? "GET") &&
      (t.parameters.some((p) => p.in === "body") || t.fixed?.some((f) => f.in === "body") || t.encoding)
      ? "only a POST, PUT or PATCH has a body"
      : undefined
  ),
  Schema.makeFilter((t) =>
    new Set(t.parameters.map((p) => p.name)).size === t.parameters.length ? undefined : "two parameters share a name"
  ),
  Schema.makeFilter((t) => {
    // Checked as they will be sent: two values for one field, or fields that do not fit together, are refused here.
    const body = bodyEntries(t, (p) => p.type === "boolean" ? true : p.type === "string" ? "" : 0)
    const built = nest(body)
    if (!built.ok) return built.reason
    const query = [
      ...t.parameters.filter((p) => p.in === "query").map((p) => p.name),
      ...(t.fixed ?? []).filter((f) => f.in === "query").map((f) => f.field)
    ]
    return new Set(query).size === query.length ? undefined : "two values for one query parameter"
  }),
  Schema.makeFilter((t) => {
    if (t.amountParam === undefined) return undefined
    const found = t.parameters.find((p) => p.name === t.amountParam)
    // Required, so no call can leave it out and be taken for one that costs nothing.
    return isWrite(t.method) && found?.required && (found.type === "number" || found.type === "integer")
      ? undefined
      : "the amount must be a required number a write is given"
  })
)

export const IntegrationSchema = Schema.Struct({
  id: Slug,
  baseUrl: Schema.String.check(Schema.isPattern(/^https?:\/\/[^\s?#]+$/)),
  /** Absent: the API takes no key. With a scheme, the key goes in `Authorization` as a bearer token or Basic user. */
  subscription: Schema.optional(
    Schema.Struct({ header: HeaderName, scheme: Schema.optional(Schema.Literals(["bearer", "basic"])) }).check(
      Schema.makeFilter((s) =>
        s.scheme !== undefined && s.header.toLowerCase() !== "authorization"
          ? "a bearer or Basic key goes in Authorization"
          : undefined
      )
    )
  ),
  tools: Schema.Array(ToolSchema).check(
    Schema.isMinLength(1),
    Schema.makeFilter((tools) =>
      new Set(tools.map((t) => t.name)).size === tools.length ? undefined : "two tools share a name"
    )
  )
})
export type Integration = typeof IntegrationSchema.Type
export type IntegrationTool = typeof ToolSchema.Type
type Parameter = IntegrationTool["parameters"][number]

/** A tool's body, field by field: the fixed values and the call's own, each where it goes. */
export function bodyEntries(
  tool: Pick<IntegrationTool, "parameters" | "fixed">,
  valueOf: (p: Parameter) => Scalar | undefined
): Array<readonly [string, Scalar]> {
  const given = tool.parameters.filter((p) => p.in === "body").flatMap((p) => {
    const value = valueOf(p)
    return value === undefined ? [] : [[p.field ?? p.name, value] as const]
  })
  const fixed = (tool.fixed ?? []).filter((f) => f.in === "body").map((f) => [f.field, f.value] as const)
  return [...fixed, ...given]
}

export const decodeIntegration = (raw: unknown) =>
  Schema.decodeUnknownEffect(IntegrationSchema)(raw, { onExcessProperty: "error" }).pipe(
    Effect.mapError((e) => new InvalidOpenApi({ reason: `invalid integration: ${e.message}` }))
  )

/** A first draft from chosen operations: the administrator edits descriptions and sensitivity before publishing. */
export const draftTools = (
  id: string,
  api: ApiDocument,
  operationIds: readonly string[]
): IntegrationTool[] => {
  const chosen = new Set(operationIds)
  return api.operations.filter((o) => chosen.has(o.id)).map((o) => ({
    name: `${id}.${o.id.replace(/[^A-Za-z0-9_-]+/g, "_")}`.slice(0, 60),
    operationId: o.id,
    path: o.path,
    description: o.summary || `${o.method} ${o.path}`,
    // Not knowable from the document, so the careful one: an administrator lowers it on purpose.
    classification: "confidential",
    capability: `${id}.${o.method === "GET" ? "read" : "write"}`,
    parameters: o.parameters.map((p) => ({ ...p })),
    ...(o.method === "GET" ? {} : { method: o.method as Method }),
    ...(o.encoding ? { encoding: o.encoding } : {})
  }))
}

/** What an administrator chose for one operation, beyond its description, sensitivity and amount. */
export interface ToolChoice {
  /** The body values offered to the model, each under a flat name. Absent: the body's top level values, as drafted. */
  arguments?: ReadonlyArray<{
    field: string
    name: string
    description?: string | undefined
    /** Offered as required even when the API can do without it. */
    required?: boolean | undefined
    scale?: 10 | 100 | 1000 | undefined
  }>
  /** Values sent on every call, in the body or the query, and never offered to the model. */
  fixed?: ReadonlyArray<{ field: string; value: Scalar }>
  /** The fields of the answer the model is given. */
  keep?: readonly string[]
}

/** Whether a fixed value is of the kind a field takes. */
const fits = (f: Pick<BodyField, "type" | "enum">, value: Scalar) =>
  (f.type === "boolean"
    ? typeof value === "boolean"
    : f.type === "string"
    ? typeof value === "string"
    : typeof value === "number" && (f.type === "number" || Number.isInteger(value))) &&
  (f.enum === undefined || f.enum.includes(String(value)))

/**
 * A drafted tool shaped as the administrator chose: the arguments the model is given, the values fixed for every call
 * and the fields kept from the answer. Or why it cannot be: every value the API needs must be either offered or fixed.
 */
export const shapeTool = (
  tool: IntegrationTool,
  operation: Operation,
  choice: ToolChoice
): IntegrationTool | string => {
  const fields = new Map((operation.fields ?? []).map((f) => [f.field, f]))
  const fixed: Array<{ in: "query" | "body"; field: string; value: Scalar }> = []
  for (const { field, value } of choice.fixed ?? []) {
    const query = tool.parameters.find((p) => p.in === "query" && p.name === field)
    const spec = fields.get(field) ?? query
    if (!spec) return `${operation.id} has no field ${field}`
    if (!fits(spec, value)) return `${field} cannot be ${JSON.stringify(value)}`
    fixed.push({ in: fields.has(field) ? "body" : "query", field, value })
  }
  const isFixed = new Set(fixed.map((f) => f.field))
  let body = tool.parameters.filter((p) => p.in === "body" && !isFixed.has(p.name))
  if (choice.arguments) {
    body = []
    for (const a of choice.arguments) {
      const f = fields.get(a.field)
      if (!f) return `${operation.id} has no field ${a.field}`
      if (isFixed.has(a.field)) return `${a.field} is both fixed and offered`
      if (a.scale !== undefined && f.type !== "integer" && f.type !== "number") {
        return `only a number is scaled: ${a.field}`
      }
      const description = a.description ?? f.description
      body.push({
        name: a.name,
        in: "body",
        // Scaled: the model gives units with a fraction (212.5), sent as a whole number of cents.
        type: a.scale === undefined ? f.type : "number",
        required: f.required || a.required === true,
        ...(f.enum ? { enum: f.enum } : {}),
        ...(description ? { description } : {}),
        ...(a.field === a.name ? {} : { field: a.field }),
        ...(a.scale === undefined ? {} : { scale: a.scale })
      })
    }
  }
  const sent = new Set([
    ...body.map((p) => p.field ?? p.name),
    ...fixed.filter((f) => f.in === "body").map((f) => f.field)
  ])
  // What the API needs: always, or because something in its group is sent.
  const inGroup = (group: string) => [...sent].some((field) => field.startsWith(`${group}[`))
  const missing = (operation.fields ?? []).find((f) =>
    !sent.has(f.field) && (f.required || (f.neededWith !== undefined && inGroup(f.neededWith)))
  )
  if (missing) return `${operation.id} needs ${missing.field}: offer it to the agent or fix it`
  const others = tool.parameters.filter((p) => p.in !== "body" && !(p.in === "query" && isFixed.has(p.name)))
  return {
    ...tool,
    parameters: [...others, ...body],
    ...(fixed.length > 0 ? { fixed } : {}),
    ...(choice.keep ? { keep: [...choice.keep] } : {})
  }
}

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
    sideEffect: isWrite(t.method) ? "write" as const : "read" as const,
    ...(isWrite(t.method) ? { summaryFields: summaryFields(t) } : {}),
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
