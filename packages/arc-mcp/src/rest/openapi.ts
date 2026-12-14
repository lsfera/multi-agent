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

export interface Operation {
  id: string
  method: string
  path: string
  summary: string
  parameters: readonly Parameter[]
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

/** A parameter we can pass, or why not. */
const parameterOf = (root: unknown, raw: unknown): Parameter | { skip: string; required: boolean } => {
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
  const values = schema.enum
  return {
    name,
    in: p.in,
    type,
    required,
    ...(type === "string" && Array.isArray(values) && values.every((v) => typeof v === "string")
      ? { enum: values as string[] }
      : {}),
    ...(text(p.description) ? { description: text(p.description) } : {})
  }
}

const operationId = (method: string, path: string, raw: Record<string, unknown>) =>
  typeof raw.operationId === "string" && raw.operationId
    ? raw.operationId
    : `${method}_${path.replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "")}`

/**
 * The fields of a POST's JSON body, one parameter each: a flat object of single values is all that is offered. A field
 * that is not one is left out if the API can do without it.
 */
const bodyOf = (root: unknown, raw: unknown): Array<Parameter | { skip: string; required: boolean }> => {
  if (raw === undefined) return []
  const unusable = [{ skip: "a body that is not a flat JSON object", required: true }]
  const body = resolve(root, raw)
  const content = isRecord(body?.content) ? body.content : {}
  const json = isRecord(content["application/json"]) ? content["application/json"] : undefined
  const schema = resolve(root, json?.schema)
  if (!schema || schema.type !== "object" || !isRecord(schema.properties)) return unusable
  const needed = new Set(Array.isArray(schema.required) ? schema.required : [])
  return Object.entries(schema.properties).map(([name, property]) => {
    const p = resolve(root, property)
    const required = needed.has(name)
    const skip = (why: string) => ({ skip: `${why}: ${name}`, required })
    if (!/^[A-Za-z0-9_.-]{1,60}$/.test(name)) return skip("an unusable field name")
    if (!p) return skip("a field that is not a single value")
    const type = p.type
    if (type !== "string" && type !== "integer" && type !== "number" && type !== "boolean") {
      return skip("a field that is not a single value")
    }
    const values = p.enum
    return {
      name,
      in: "body" as const,
      type,
      required,
      ...(type === "string" && Array.isArray(values) && values.every((v) => typeof v === "string")
        ? { enum: values as string[] }
        : {}),
      ...(text(p.description) ? { description: text(p.description) } : {})
    }
  })
}

const operationOf = (root: unknown, path: string, method: string, item: Record<string, unknown>): Operation => {
  const raw = isRecord(item[method]) ? item[method] : {}
  const listed = [item.parameters, raw.parameters].flatMap((x) => Array.isArray(x) ? x : [])
  const found = [
    ...listed.map((p) => parameterOf(root, p)),
    ...(method === "post" ? bodyOf(root, raw.requestBody) : [])
  ]
  // An operation's own parameter replaces the path's one of the same name and place.
  const byName = new Map<string, Parameter>()
  for (const p of found) if ("name" in p) byName.set(`${p.in} ${p.name}`, p)
  const parameters = [...byName.values()]
  const blocking = found.find((p): p is { skip: string; required: boolean } => "skip" in p && p.required)
  const inPath = [...path.matchAll(/\{([^}]*)\}/g)].flatMap((m) => m[1] === undefined ? [] : [m[1]])
  const unsupported = method !== "get" && method !== "post"
    ? "only GET and POST are supported"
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
    ...(unsupported ? { unsupported } : {})
  }
}

export const readOpenApi = (document: unknown): Effect.Effect<ApiDocument, InvalidOpenApi> =>
  Effect.gen(function*() {
    const doc = yield* Schema.decodeUnknownEffect(Document)(document).pipe(
      Effect.mapError((e) => new InvalidOpenApi({ reason: `not an OpenAPI 3 document: ${e.message}` }))
    )
    const operations = Object.entries(doc.paths).flatMap(([path, item]) =>
      METHODS.filter((m) => m in item).map((m) => operationOf(document, path, m, item))
    )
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
