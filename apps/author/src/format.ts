import { AgentSpecSchema } from "@agent-platform/arc-llm"
import {
  IntegrationRequestSchema,
  JobSchema,
  PACK_FORMAT,
  PackManifestSchema
} from "@agent-platform/control-api/authoring"
import { Schema } from "effect"

// The formats of a pack's files as JSON Schema, made from the schemas the platform reads them with: nothing here is
// kept by hand, so nothing can fall behind. What a schema cannot say (how parts fit together, limits that depend on two
// fields) only the check knows. They are also published, as contracts/schema/<part>.<version>.schema.json; a test holds
// those files to this (docs/author-formats.md).

type Json = Record<string, unknown>
const isRecord = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v)
const NOT_JSON = JSON.stringify({ type: "string", enum: ["Infinity", "-Infinity", "NaN"] })

/**
 * As the files are read: a field that may be left out is left out and never null, a field that is not listed is refused,
 * and the numbers JSON has no way to write are not offered.
 */
export const asRead = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(asRead)
  if (!isRecord(v)) return v
  const { anyOf, ...rest } = v
  if (Array.isArray(anyOf)) {
    const kept = anyOf.filter((x) => !(isRecord(x) && x.type === "null") && JSON.stringify(x) !== NOT_JSON).map(asRead)
    const only = kept[0]
    return { ...(asRead(rest) as Json), ...(kept.length === 1 && isRecord(only) ? only : { anyOf: kept }) }
  }
  return Object.fromEntries(
    Object.entries(rest).filter(([k, x]) => !(k === "maximum" && x === Number.MAX_SAFE_INTEGER))
      .map(([k, x]) => [k, k === "additionalProperties" && x === true && "properties" in rest ? false : asRead(x)])
  )
}

const { team: _team, tenant: _tenant, ...jobFields } = JobSchema.fields
const { document: _document, ...apiFields } = IntegrationRequestSchema.fields

const SCHEMAS = {
  pack: { name: "Agent pack", file: "pack.json", schema: PackManifestSchema },
  agent: { name: "Agent", file: "agents/<id>.spec.json", schema: AgentSpecSchema },
  job: { name: "Job of a pack", file: "jobs/<id>.job.json", schema: Schema.Struct(jobFields) },
  api: {
    name: "API of a pack",
    file: "integrations/<id>.json, beside its document <id>.openapi.json",
    schema: Schema.Struct(apiFields)
  }
} as const
/** The parts written in JSON. A skill is Markdown. */
export type JsonPart = keyof typeof SCHEMAS
export const JSON_PARTS = Object.keys(SCHEMAS) as readonly JsonPart[]

export const PARTS = ["pack", "agent", "job", "api", "skill"] as const
export type Part = typeof PARTS[number]

/** The format of one kind of file, as it is published. */
export const schemaOf = (part: JsonPart): Json => {
  const { file, name, schema } = SCHEMAS[part]
  const { definitions, schema: root } = Schema.toJsonSchemaDocument(schema)
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    $id: `https://example.invalid/agent-platform/${PACK_FORMAT}/${part}.schema.json`,
    title: `${name}, ${PACK_FORMAT} (BETA)`,
    description: `${file}. Made from the platform's own schemas, never edited by hand. It gives the shape: `
      + "further limits, and how the parts fit together, only `pnpm author check` knows.",
    ...(asRead(root) as Json),
    ...(Object.keys(definitions).length > 0 ? { $defs: asRead(definitions) } : {})
  }
}

const BETA =
  `Format ${PACK_FORMAT}, a beta: files that are right now stay right in it; a later version may ask for changes.`

export const formatOf = (part: Part): string => {
  if (part === "skill") {
    return [
      "skills/<id>/SKILL.md, 16 KB at most:",
      "",
      "---",
      "name: <id, the name of its folder>",
      "description: <when to read it: the agent sees this line, and reads the rest when it applies>",
      "---",
      "The rules, as you would tell them to a person.",
      "",
      BETA
    ].join("\n")
  }
  return `${SCHEMAS[part].file}\n${BETA}\n\n${JSON.stringify(schemaOf(part), null, 2)}`
}
