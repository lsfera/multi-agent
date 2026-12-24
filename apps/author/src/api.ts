import { type ApiDocument, type Operation, readOpenApi, Slug } from "@agent-platform/arc-mcp"
import { draftRequest, type IntegrationRequest } from "@agent-platform/control-api/authoring"
import { Effect, Schema } from "effect"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { AuthorError, files, messageOf, refuse } from "./errors"
import { exists, mustBePack, TODO } from "./pack"

// An API's OpenAPI document, read as the platform reads it: which operations can be tools, and a pack's two files for
// the few that are chosen. A document may be megabytes long, and a pack needs only the part its agents use.

/** How many operations are listed at once: a search narrows a long document. */
const LISTED = 60

const readDocument = (path: string) =>
  Effect.gen(function*() {
    const text = yield* files(`cannot read ${path}`, () => readFile(path, "utf8"))
    const document = yield* Effect.try({
      try: () => JSON.parse(text) as unknown,
      catch: (e) =>
        new AuthorError({ reason: `${path} is not JSON (${messageOf(e)}): a YAML document has to be turned into JSON` })
    })
    const api = yield* Effect.mapError(readOpenApi(document), (e) => new AuthorError({ reason: e.reason }))
    return { document, api }
  })

const line = (o: Operation) =>
  o.unsupported
    ? `- ${o.id}: ${o.method} ${o.path}. Cannot be a tool: ${o.unsupported}`
    : `- ${o.id}: ${o.method} ${o.path}${o.method === "GET" ? "" : " (changes something)"}. ${
      o.summary.split("\n", 1)[0]!.slice(0, 160)
    }`

const values = (o: Operation) => {
  const offered = o.parameters.map((p) =>
    `    ${p.name}: ${p.type}${p.required ? "" : ", optional"}${
      p.enum ? `, one of ${p.enum.slice(0, 12).join(", ")}` : ""
    }`
    + `${p.description ? `. ${p.description.split("\n", 1)[0]!.slice(0, 160)}` : ""}`
  )
  // What is not a top level value of the body is offered only when it is named, under "arguments".
  const nested = (o.fields ?? []).filter((f) => !o.parameters.some((p) => p.in === "body" && p.name === f.field))
  return [
    offered.length > 0 ? "  Offered to the agent, unless you choose otherwise:" : "  It takes nothing.",
    ...offered,
    ...(nested.length > 0
      ? [
        `  Values inside the body, offered only when named under "arguments" or set under "fixed":`,
        ...nested.slice(0, LISTED).map((f) => `    ${f.field}: ${f.type}${f.required ? "" : ", optional"}`),
        ...(nested.length > LISTED ? [`    and ${nested.length - LISTED} more`] : [])
      ]
      : [])
  ]
}

const operationOf = (api: ApiDocument, id: string) => {
  const found = api.operations.find((o) => o.id === id)
  return found ? Effect.succeed(found) : refuse(`the document has no operation ${id}`)
}

/** What a document offers: a line for each operation, or all there is to say of the ones named. */
export const readApi = (
  path: string,
  o: { readonly find?: string | undefined; readonly operations?: readonly string[] | undefined }
) =>
  Effect.gen(function*() {
    const { api } = yield* readDocument(path)
    if (o.operations && o.operations.length > 0) {
      const chosen = yield* Effect.forEach(o.operations, (id) => operationOf(api, id))
      return chosen.flatMap((x) => [line(x), ...(x.unsupported ? [] : values(x))]).join("\n")
    }
    const words = (o.find ?? "").toLowerCase().split(/\s+/).filter((w) => w !== "")
    const found = api.operations.filter((x) => {
      const text = `${x.id} ${x.path} ${x.summary}`.toLowerCase()
      return words.every((w) => text.includes(w))
    })
    return [
      `${api.title}: ${found.length} of ${api.operations.length} operations${words.length > 0 ? " match" : ""}${
        api.suggestedBaseUrl ? `, at ${api.suggestedBaseUrl}` : ""
      }.`,
      ...found.slice(0, LISTED).map(line),
      ...(found.length > LISTED ? [`and ${found.length - LISTED} more: narrow them with a search`] : [])
    ].join("\n")
  })

/**
 * The body's values to offer: those at its top level, as when nothing is chosen, and those inside it that the API cannot
 * do without. Nothing when the first are enough.
 */
const offered = (o: Operation) => {
  const fields = o.fields ?? []
  const sent = new Set(o.parameters.filter((p) => p.in === "body").map((p) => p.name))
  const top = sent.size
  const needed = () =>
    fields.find((f) =>
      !sent.has(f.field)
      && (f.required || (f.neededWith !== undefined && [...sent].some((s) => s.startsWith(`${f.neededWith}[`))))
    )
  for (let f = needed(); f !== undefined; f = needed()) sent.add(f.field)
  return sent.size === top ? undefined : [...sent].map((field) => ({
    field,
    name: field.replaceAll("]", "").replaceAll("[", "_").slice(0, 60)
  }))
}

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v)

/** Every `#/components/<kind>/<name>` a value points to. */
const pointsTo = (v: unknown): readonly string[] =>
  Array.isArray(v)
    ? v.flatMap(pointsTo)
    : isRecord(v)
    ? Object.entries(v).flatMap(([k, x]) => k === "$ref" && typeof x === "string" ? [x] : pointsTo(x))
    : []

/** What an operation answers is not read from the document, and what it points to can be most of it. */
const withoutAnswers = (operation: unknown): unknown =>
  isRecord(operation)
    ? Object.fromEntries(
      Object.entries(operation).filter(([k]) => !["responses", "callbacks", "tags", "externalDocs"].includes(k))
    )
    : operation

/** The document with the chosen operations alone, and what they point to. */
export const trimmed = (document: unknown, chosen: ReadonlyArray<Pick<Operation, "method" | "path">>): Json => {
  const doc = isRecord(document) ? document : {}
  const all = isRecord(doc.paths) ? doc.paths : {}
  const paths: Json = {}
  for (const [path, item] of Object.entries(all)) {
    const methods = new Set(chosen.filter((o) => o.path === path).map((o) => o.method.toLowerCase()))
    if (methods.size === 0 || !isRecord(item)) continue
    paths[path] = Object.fromEntries(
      Object.entries(item).flatMap(([k, v]) =>
        methods.has(k) ? [[k, withoutAnswers(v)]] : k === "parameters" ? [[k, v]] : []
      )
    )
  }
  const components: Record<string, Json> = {}
  const from = isRecord(doc.components) ? doc.components : {}
  const waiting = [...pointsTo(paths)]
  const seen = new Set<string>()
  for (let ref = waiting.pop(); ref !== undefined; ref = waiting.pop()) {
    if (seen.has(ref)) continue
    seen.add(ref)
    const [, kind, name] = /^#\/components\/([^/]+)\/([^/]+)/.exec(ref) ?? []
    if (kind === undefined || name === undefined) continue
    const key = name.replaceAll("~1", "/").replaceAll("~0", "~")
    const group = from[kind]
    if (!isRecord(group) || !Object.hasOwn(group, key)) continue
    ;(components[kind] ??= {})[key] = group[key]
    waiting.push(...pointsTo(group[key]))
  }
  return {
    openapi: doc.openapi,
    info: doc.info,
    ...(doc.servers === undefined ? {} : { servers: doc.servers }),
    paths,
    ...(Object.keys(components).length > 0 ? { components } : {})
  }
}

const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`

/** Writes a pack's two files for one API: the chosen operations, and the part of the document that says them. */
export const addApi = (
  folder: string,
  o: {
    readonly id: string
    readonly document: string
    readonly operations: readonly string[]
    readonly address?: string | undefined
  }
) =>
  Effect.gen(function*() {
    if (!Schema.is(Slug)(o.id)) {
      return yield* refuse(`"${o.id}" cannot be an API's id: lower case letters, digits and dashes`)
    }
    yield* mustBePack(folder)
    if (o.operations.length === 0) return yield* refuse("name at least one operation")
    const { api, document } = yield* readDocument(o.document)
    const chosen = yield* Effect.forEach(o.operations, (id) => operationOf(api, id))
    const not = chosen.find((x) => x.unsupported)
    if (not) return yield* refuse(`${not.id} cannot be a tool: ${not.unsupported}`)
    const address = o.address ?? api.suggestedBaseUrl
    if (address === undefined) return yield* refuse("the document does not say where the API is: give its address")
    const request: IntegrationRequest = {
      id: o.id,
      baseUrl: address,
      document: trimmed(document, chosen),
      operations: chosen.map((x) => {
        const inside = offered(x)
        return {
          id: x.id,
          description: x.summary.trim() === "" ? `${TODO}: what it does, for the agent` : x.summary.trim(),
          // As the console drafts one: the careful word, lowered on purpose by whoever knows the data.
          classification: "confidential" as const,
          ...(inside ? { arguments: inside } : {})
        }
      })
    }
    yield* Effect.mapError(draftRequest(request), (e) => new AuthorError({ reason: `${o.id}: ${e.reason}` }))
    const at = (name: string) => join(folder, "integrations", name)
    const paths = [at(`${o.id}.json`), at(`${o.id}.openapi.json`)] as const
    for (const path of paths) {
      if (yield* exists(path)) {
        return yield* refuse(`${path} is already there: change it, or choose another id`)
      }
    }
    yield* files(`cannot write in ${folder}`, async () => {
      const { document: kept, ...rest } = request
      await mkdir(join(folder, "integrations"), { recursive: true })
      await writeFile(paths[0], json(rest))
      await writeFile(paths[1], json(kept))
    })
    return [
      `Wrote ${paths.join(" and ")}.`,
      "Agents name its tools:",
      ...(yield* Effect.orDie(draftRequest(request))).tools.map((t) => `- ${t.name}`),
      "Now, in the first file: rewrite each description for the agent that reads it, set each classification (public,",
      `internal, confidential, restricted), and name the "amountParam" of an operation that moves money.`
    ].join("\n")
  })
