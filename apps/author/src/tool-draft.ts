import type { inspectServer, McpTool } from "@agent-platform/arc-mcp"
import type { Effect } from "effect"
import { TODO } from "./pack"
import type { ToolEntry } from "./tool-folder"

// manifest.json as far as a running server can say it: the parameters, the fields of the answer, the digest that ties
// the two together. What decides who may use a tool and who approves it is never taken from the server: it stays as a
// person wrote it, or at TODO until one does. What agents see is never widened on the way either: a new optional
// parameter or a new field of a tool that is already there is reported, not added.

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v)
export type Offered = Effect.Success<ReturnType<typeof inspectServer>>["tools"][number]

/** A tool of a manifest that may not be finished, so not yet one the platform would take. */
type Draft = Json & { name: string; remoteName: string }
type Parameter = McpTool["parameters"][string]
type Field = { type: "string" | "number" | "boolean"; required?: false }

const TYPES: Readonly<Record<string, Field["type"]>> = {
  string: "string",
  number: "number",
  integer: "number",
  boolean: "boolean"
}

/** Follows a reference within the schema, and gives a choice between something and nothing as that something. */
const plain = (v: unknown, root: Json): { schema: Json; nullable: boolean } => {
  let schema = isRecord(v) ? v : {}
  let nullable = false
  for (let depth = 0; depth < 5; depth++) {
    if (typeof schema["$ref"] === "string") {
      const found = schema["$ref"].replace(/^#\//, "").split("/").reduce<unknown>(
        (at, key) => isRecord(at) ? at[key] : undefined,
        root
      )
      schema = isRecord(found)
        ? { ...found, ...("description" in schema ? { description: schema["description"] } : {}) }
        : {}
      continue
    }
    const choices = Array.isArray(schema["anyOf"]) ? schema["anyOf"].filter(isRecord) : []
    const real = choices.filter((c) => c["type"] !== "null")
    if (real.length !== 1) break
    nullable ||= choices.length > 1
    const { anyOf: _, ...rest } = schema
    schema = { ...real[0], ...rest }
  }
  return { schema, nullable }
}

const namesOf = (v: unknown) => new Set(Array.isArray(v) ? v.filter((x) => typeof x === "string") : [])

const parametersOf = (input: Json) => {
  const required = namesOf(input["required"])
  const taken: Record<string, Parameter> = {}
  const refused: string[] = []
  for (const [name, v] of Object.entries(isRecord(input["properties"]) ? input["properties"] : {})) {
    const { schema } = plain(v, input)
    const type = TYPES[String(schema["type"])]
    if (!type) {
      refused.push(name)
      continue
    }
    const values = schema["enum"] ?? (typeof schema["const"] === "string" ? [schema["const"]] : undefined)
    taken[name] = {
      type,
      ...(required.has(name) ? {} : { required: false }),
      ...(typeof schema["description"] === "string" ? { description: schema["description"] } : {}),
      ...(type === "string" && Array.isArray(values) ? { enum: values.map(String) } : {})
    }
  }
  return { taken, refused, required }
}

/** The fields of the rows a tool answers with, or nothing when it answers with text. */
const fieldsOf = (output: Json | undefined) => {
  if (!output) return undefined
  // An answer that is not an object by itself is announced inside one, under `result`, and sent without it.
  const properties = isRecord(output["properties"]) ? output["properties"] : {}
  const wrapped = Object.keys(properties).join() === "result" && output["title"] === undefined
  let { schema } = plain(wrapped ? properties["result"] : output, output)
  if (schema["type"] === "array") schema = plain(schema["items"], output).schema
  if (schema["type"] !== "object" || !isRecord(schema["properties"])) return undefined
  const required = namesOf(schema["required"])
  const taken: Record<string, Field> = {}
  const refused: string[] = []
  for (const [name, v] of Object.entries(schema["properties"])) {
    const { nullable, schema: field } = plain(v, output)
    const type = TYPES[String(field["type"])]
    if (type) taken[name] = { type, ...(required.has(name) && !nullable ? {} : { required: false as const }) }
    else refused.push(name)
  }
  return { taken, refused }
}

const quoted = (names: readonly string[]) => names.join(", ")

/** One tool as the server has it now, over what a person wrote of it before. */
const draftTool = (id: string, t: Offered, before: Json | undefined): { tool: Draft; notes: string[] } => {
  const name = typeof before?.["name"] === "string" ? before["name"] : `${id}.${t.name}`
  const notes: string[] = []
  const note = (text: string) => notes.push(`${name}: ${text}`)

  const input = parametersOf(t.inputSchema as Json)
  const old = isRecord(before?.["parameters"]) ? before["parameters"] : undefined
  const idempotency = before?.["idempotency"]
  const filled = new Set([
    ...Object.keys(isRecord(before?.["fixed"]) ? before["fixed"] : {}),
    ...(isRecord(idempotency) && typeof idempotency["argument"] === "string" ? [idempotency["argument"]] : [])
  ])
  const parameters: Json = {}
  const left: string[] = []
  for (const [p, spec] of Object.entries(input.taken)) {
    if (filled.has(p)) continue
    const was = old?.[p]
    if (old && !isRecord(was) && !input.required.has(p)) left.push(p)
    else {
      parameters[p] = { ...spec, ...(isRecord(was) && was["description"] ? { description: was["description"] } : {}) }
    }
  }
  if (left.length > 0) note(`also takes ${quoted(left)}, which you had left out: agents are not told of it`)
  if (input.refused.length > 0) {
    note(`${quoted(input.refused)} cannot be offered: a parameter is a text, a number or a yes or no`)
  }

  const output = fieldsOf(isRecord(t.outputSchema) ? t.outputSchema : undefined)
  const result = isRecord(before?.["result"]) ? before["result"] : undefined
  let answer: Json = { kind: "text" }
  if (output) {
    const kept = isRecord(result?.["fields"]) ? result["fields"] : undefined
    const fields = Object.fromEntries(Object.entries(output.taken).filter(([f]) => !kept || f in kept))
    const more = Object.keys(output.taken).filter((f) => !(f in fields))
    if (more.length > 0) note(`also answers with ${quoted(more)}, which you had left out: agents do not see it`)
    if (output.refused.length > 0) {
      note(`${quoted(output.refused)} of its answer cannot be passed on: a field is a text, a number or a yes or no`)
    }
    answer = { kind: "rows", key: typeof result?.["key"] === "string" ? result["key"] : "rows", fields }
  }

  if (!output && !before && !isRecord(t.outputSchema)) {
    note("does not say what its answer looks like, so an agent gets it as a text: give the function a return type")
  }

  const written = (field: string, otherwise: unknown = TODO) => before?.[field] ?? otherwise
  const description = t.description?.trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, " ")
  const { name: _n, remoteName: _r, ...rest } = before ?? {}
  return {
    tool: {
      ...rest,
      name,
      remoteName: t.name,
      inputSchemaDigest: t.inputSchemaDigest,
      description: written("description", description || TODO),
      sideEffect: written("sideEffect"),
      classification: written("classification"),
      capability: written("capability"),
      parameters,
      result: answer
    },
    notes
  }
}

/** The manifest of what the server offers now, and what its author should know about the changes. */
export const draftManifest = (entry: ToolEntry, offered: readonly Offered[], before: unknown) => {
  const old = isRecord(before) && Array.isArray(before["tools"]) ? before["tools"].filter(isRecord) : []
  const drafts = offered.map((t) => draftTool(entry.id, t, old.find((o) => o["remoteName"] === t.name)))
  const gone = old.filter((o) => !offered.some((t) => t.name === o["remoteName"]))
  return {
    manifest: {
      server: { id: entry.id, name: entry.id, version: entry.version },
      tools: drafts.map((d) => d.tool)
    },
    notes: [
      ...drafts.flatMap((d) => d.notes),
      ...gone.map((o) => `${String(o["name"])}: taken out, as the server has no ${String(o["remoteName"])} any more`)
    ],
    open: drafts.filter(({ tool }) => Object.values(tool).includes(TODO)).map(({ tool }) => tool.name)
  }
}
