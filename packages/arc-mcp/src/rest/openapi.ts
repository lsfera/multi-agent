import { Data, Effect, Schema } from "effect"

// Reads an OpenAPI 3 document into the operations an administrator can choose from. The document is untrusted: only the
// parts below are decoded, references are followed inside the document only, and anything that does not fit is listed
// as unsupported with a reason rather than guessed.

export class InvalidOpenApi extends Data.TaggedError("InvalidOpenApi")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

export interface Parameter {
  name: string
  in: "path" | "query" | "body"
  type: "string" | "integer" | "number" | "boolean"
  required: boolean
  enum?: readonly string[]
  /** The document's text. Shown to the administrator; it reaches a model only once reviewed. */
  description?: string
}

/** One value somewhere in a body, nested or not, which an administrator can offer to the model or fix. */
export interface BodyField {
  /** As forms write it: `line_items[0][price_data][unit_amount]`. A list is offered at its first position. */
  field: string
  type: "string" | "integer" | "number" | "boolean"
  /** Needed whenever the body is sent: required at each level down to it. */
  required: boolean
  /** Needed whenever anything inside this group is sent (`line_items[0][price_data]` for its `currency`). */
  neededWith?: string
  enum?: readonly string[]
  description?: string
}

export interface Operation {
  id: string
  method: string
  path: string
  summary: string
  /** Path and query parameters, and the body's top level values: what is offered when nothing else is chosen. */
  parameters: readonly Parameter[]
  /** Absent: a JSON body, or none. */
  encoding?: "form"
  /** Every single value of the body, nested ones included, for an administrator to offer under a name or fix. */
  fields?: readonly BodyField[]
  /** Why it cannot be offered as a tool. */
  unsupported?: string
}

export interface ApiDocument {
  title: string
  /** The first server the document names: a suggestion, the administrator sets the address. */
  suggestedBaseUrl?: string
  operations: readonly Operation[]
}

const Unknown = Schema.Record(Schema.String, Schema.Unknown)
const Document = Schema.Struct({
  openapi: Schema.String.check(Schema.isPattern(/^3\./)),
  info: Schema.Struct({ title: Schema.String }),
  servers: Schema.optional(Schema.Array(Schema.Struct({ url: Schema.String }))),
  paths: Schema.Record(Schema.String, Unknown),
  components: Schema.optional(Unknown)
})

const METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"]
const SUPPORTED = new Set(["get", "post", "put", "patch", "delete"])
const WITH_BODY = new Set(["post", "put", "patch"])
const SCALARS = new Set(["string", "integer", "number", "boolean"])
/** Enough for an API's real bodies; past it, optional values are not listed. */
const MAX_FIELDS = 400
/**
 * How much of a document is looked at. References let a few lines say something endless (a group that holds itself many
 * times over), so what is read is counted as it is read, not by the size of the document.
 */
const MAX_READ = 1_000_000
class TooMuch extends Error {}
interface Reading {
  readonly root: unknown
  read: number
}
const count = (doc: Reading, n: number) => {
  if ((doc.read += n) > MAX_READ) throw new TooMuch()
}
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)

/** `#/components/...` only. Anything else (another file, a URL) is not followed. */
const resolve = (root: unknown, value: unknown, depth = 0): Record<string, unknown> | undefined => {
  if (!isRecord(value)) return undefined
  const ref = value.$ref
  if (typeof ref !== "string") return value
  if (depth > 8 || !ref.startsWith("#/")) return undefined
  let at: unknown = root
  for (const part of ref.slice(2).split("/")) {
    const key = part.replaceAll("~1", "/").replaceAll("~0", "~")
    at = isRecord(at) && Object.hasOwn(at, key) ? at[key] : undefined
  }
  return resolve(root, at, depth + 1)
}

const text = (v: unknown) => typeof v === "string" ? v.slice(0, 500) : ""

/** The values a text may have, when the schema lists them. */
const enumOf = (doc: Reading, { enum: values, type }: Record<string, unknown>): { enum?: string[] } => {
  if (type !== "string" || !Array.isArray(values)) return {}
  count(doc, values.length)
  return values.every((v) => typeof v === "string") ? { enum: values as string[] } : {}
}

/** A parameter we can pass, or why not. */
const parameterOf = (doc: Reading, raw: unknown): Parameter | { skip: string; required: boolean } => {
  const { root } = doc
  count(doc, 1)
  const p = resolve(root, raw)
  if (!p || typeof p.name !== "string") return { skip: "a parameter that cannot be read", required: true }
  const name = p.name
  const required = p.required === true || p.in === "path"
  const skip = (why: string) => ({ skip: `${why}: ${name}`, required })
  if (p.in !== "path" && p.in !== "query") return skip(`a ${String(p.in)} parameter`)
  if (!/^[A-Za-z0-9_.-]{1,60}$/.test(name)) return skip("an unusable parameter name")
  const schema = resolve(root, p.schema)
  if (!schema) return skip("a parameter that is not a single value")
  const type = schema.type
  if (type !== "string" && type !== "integer" && type !== "number" && type !== "boolean") {
    return skip("a parameter that is not a single value")
  }
  return {
    name,
    in: p.in,
    type,
    required,
    ...enumOf(doc, schema),
    ...(text(p.description) ? { description: text(p.description) } : {})
  }
}

const operationId = (method: string, path: string, raw: Record<string, unknown>) =>
  typeof raw.operationId === "string" && raw.operationId
    ? raw.operationId
    : `${method}_${path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`

/**
 * One branch of an `anyOf` or `oneOf`: a group or a list before a single value, and never Stripe's way of saying
 * "unset" (an empty string as the only value).
 */
const branchOf = (doc: Reading, schema: Record<string, unknown>): Record<string, unknown> | undefined => {
  const choices = [schema.anyOf, schema.oneOf].flatMap((x) => Array.isArray(x) ? x : [])
  if (choices.length === 0) return schema
  count(doc, choices.length)
  const branches = choices.map((c) => resolve(doc.root, c)).filter((b): b is Record<string, unknown> =>
    b !== undefined && !(Array.isArray(b.enum) && b.enum.length === 1 && b.enum[0] === "")
  )
  return branches.find((b) => b.type === "object" || b.type === "array") ?? branches[0]
}

/**
 * Every single value of a body schema, at its path, down to a depth; groups of free-form keys are left out. `need` is
 * the group whose presence makes this one needed: "" for the body itself, nothing when it may always be left out.
 */
const leavesOf = (
  doc: Reading,
  raw: unknown,
  path: string,
  need: string | undefined,
  depth: number,
  out: BodyField[]
) => {
  if (out.length >= MAX_FIELDS && need !== "") return
  count(doc, 1)
  const found = resolve(doc.root, raw)
  const schema = found && branchOf(doc, found)
  if (!schema || depth > 6) return
  const type = schema.type
  if (typeof type === "string" && SCALARS.has(type)) {
    out.push({
      field: path,
      type: type as BodyField["type"],
      required: need === "",
      ...(need ? { neededWith: need } : {}),
      ...enumOf(doc, schema),
      ...(text(schema.description) || text(found.description)
        ? { description: text(schema.description) || text(found.description) }
        : {})
    })
    return
  }
  // A list is sent from its first position, so that one is needed whenever the list is.
  if (type === "array") return leavesOf(doc, schema.items, `${path}[0]`, need ?? path, depth + 1, out)
  if (type !== "object" || !isRecord(schema.properties)) return
  const properties = Object.entries(schema.properties)
  const needed = new Set(Array.isArray(schema.required) ? schema.required : [])
  count(doc, properties.length + needed.size)
  for (const [name, property] of properties) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(name)) continue
    // Required inside this group: needed whenever the group is, or whenever anything in it is sent.
    const child = needed.has(name) ? (need ?? path) : undefined
    leavesOf(doc, property, path ? `${path}[${name}]` : name, child, depth + 1, out)
  }
}

/**
 * A body's values: those at its top level are offered as parameters when nothing else is chosen; every value, nested
 * ones included, is listed for an administrator to offer under a name or fix. A required value that is not a single
 * one, and has none inside it, cannot be sent.
 */
const bodyOf = (doc: Reading, raw: unknown): {
  parameters: Array<Parameter | { skip: string; required: boolean }>
  encoding?: "form"
  fields: BodyField[]
} => {
  if (raw === undefined) return { parameters: [], fields: [] }
  const { root } = doc
  const body = resolve(root, raw)
  const content = isRecord(body?.content) ? body.content : {}
  const json = isRecord(content["application/json"]) ? content["application/json"] : undefined
  const form = isRecord(content["application/x-www-form-urlencoded"])
    ? content["application/x-www-form-urlencoded"]
    : undefined
  const schema = resolve(root, (json ?? form)?.schema)
  const encoding = json ? {} : { encoding: "form" as const }
  if (!schema || schema.type !== "object" || !isRecord(schema.properties)) {
    return {
      parameters: [{ skip: "a body that is not a JSON or form encoded object", required: body?.required === true }],
      fields: []
    }
  }
  const needed = new Set(Array.isArray(schema.required) ? schema.required : [])
  const fields: BodyField[] = []
  const properties = Object.entries(schema.properties)
  count(doc, properties.length + needed.size)
  const parameters = properties.map(([name, property]) => {
    const required = needed.has(name)
    const skip = (why: string) => ({ skip: `${why}: ${name}`, required })
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,59}$/.test(name)) return skip("an unusable field name")
    const before = fields.length
    leavesOf(doc, property, name, required ? "" : undefined, 0, fields)
    const top = fields.slice(before).find((f) => f.field === name)
    // Nested values can be offered one by one, so only a required value with none to offer blocks the operation.
    if (!top) {
      return fields.length > before
        ? { skip: `a group of values: ${name}`, required: false }
        : skip("a field with no single value in it")
    }
    const { field: _, ...rest } = top
    return { name, in: "body" as const, ...rest }
  })
  return { parameters, ...encoding, fields }
}

const operationOf = (doc: Reading, path: string, method: string, item: Record<string, unknown>): Operation => {
  const raw = isRecord(item[method]) ? item[method] : {}
  const listed = [item.parameters, raw.parameters].flatMap((x) => Array.isArray(x) ? x : [])
  const body = WITH_BODY.has(method) ? bodyOf(doc, raw.requestBody) : { parameters: [], fields: [] }
  const found = [...listed.map((p) => parameterOf(doc, p)), ...body.parameters]
  // An operation's own parameter replaces the path's one of the same name and place.
  const byName = new Map<string, Parameter>()
  for (const p of found) if ("name" in p) byName.set(`${p.in} ${p.name}`, p)
  const parameters = [...byName.values()]
  const blocking = found.find((p): p is { skip: string; required: boolean } => "skip" in p && p.required)
  const inPath = [...path.matchAll(/\{([^}]*)\}/g)].flatMap((m) => m[1] === undefined ? [] : [m[1]])
  const unsupported = !SUPPORTED.has(method)
    ? "only GET, POST, PUT, PATCH and DELETE are supported"
    : blocking
    ? `needs ${blocking.skip}`
    : inPath.some((n) => !parameters.some((p) => p.in === "path" && p.name === n))
    ? "a part of the path has no parameter"
    : !path.startsWith("/") || /[?#\\]|\/\.\.?(\/|$)/.test(path)
    ? "an unusable path"
    : new Set(parameters.map((p) => p.name)).size !== parameters.length
    ? "two parameters share a name"
    : undefined
  return {
    id: operationId(method, path, raw),
    method: method.toUpperCase(),
    path,
    summary: text(raw.summary) || text(raw.description),
    parameters,
    ...(body.encoding ? { encoding: body.encoding } : {}),
    ...(body.fields.length > 0 ? { fields: body.fields } : {}),
    ...(unsupported ? { unsupported } : {})
  }
}

export const readOpenApi = (document: unknown): Effect.Effect<ApiDocument, InvalidOpenApi> =>
  Effect.gen(function*() {
    const doc = yield* Schema.decodeUnknownEffect(Document)(document).pipe(
      Effect.mapError((e) => new InvalidOpenApi({ reason: `not an OpenAPI 3 document: ${e.message}` }))
    )
    const reading: Reading = { root: document, read: 0 }
    const operations = yield* Effect.try({
      try: () =>
        Object.entries(doc.paths).flatMap(([path, item]) =>
          METHODS.filter((m) => m in item).map((m) => operationOf(reading, path, m, item))
        ),
      // Anything else is a mistake of this file, and is not the document's fault.
      catch: (e) => {
        if (!(e instanceof TooMuch)) throw e
        return new InvalidOpenApi({ reason: "the document says too much to be read: leave out what is not needed" })
      }
    })
    const seen = new Map<string, number>()
    for (const o of operations) seen.set(o.id, (seen.get(o.id) ?? 0) + 1)
    const suggested = doc.servers?.[0]?.url
    return {
      title: doc.info.title,
      ...(suggested ? { suggestedBaseUrl: suggested } : {}),
      operations: operations.map((o) => (seen.get(o.id) ?? 0) > 1 ? { ...o, unsupported: "its id is used twice" } : o)
    }
  })

/**
 * The operations an administrator ends up with, as an explicit list of ids. "All except these" is only a way to choose:
 * what is kept is what was chosen, so an operation added to the API later is not offered until someone picks it.
 */
export const chooseOperations = (
  api: ApiDocument,
  choice: { only: readonly string[] } | { allExcept: readonly string[] }
): Effect.Effect<readonly string[], InvalidOpenApi> => {
  const usable = new Set(api.operations.filter((o) => !o.unsupported).map((o) => o.id))
  const named = "only" in choice ? choice.only : choice.allExcept
  const known = new Set(api.operations.map((o) => o.id))
  const unknown = named.find((id) => !known.has(id))
  // A misspelt id in a block list would silently let the operation through.
  if (unknown !== undefined) return Effect.fail(new InvalidOpenApi({ reason: `no operation ${unknown}` }))
  if ("allExcept" in choice) {
    const blocked = new Set(choice.allExcept)
    return Effect.succeed([...usable].filter((id) => !blocked.has(id)))
  }
  const bad = choice.only.find((id) => !usable.has(id))
  return bad === undefined
    ? Effect.succeed([...new Set(choice.only)])
    : Effect.fail(new InvalidOpenApi({ reason: `${bad} cannot be offered as a tool` }))
}
