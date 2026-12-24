import { AgentSpecSchema } from "@agent-platform/arc-llm"
import { IntegrationRequestSchema, JobSchema, PackManifestSchema } from "@agent-platform/control-api/authoring"
import { Schema } from "effect"

// The formats of a pack's files as JSON Schema, made from the schemas the platform reads them with: nothing here is
// kept by hand, so nothing can fall behind. What a schema cannot say (how parts fit together, limits that depend on two
// fields) only the check knows.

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
  pack: { file: "pack.json", schema: PackManifestSchema },
  agent: { file: "agents/<id>.spec.json", schema: AgentSpecSchema },
  job: { file: "jobs/<id>.job.json", schema: Schema.Struct(jobFields) },
  api: { file: "integrations/<id>.json, beside its document <id>.openapi.json", schema: Schema.Struct(apiFields) }
} as const

export const PARTS = ["pack", "agent", "job", "api", "skill"] as const
export type Part = typeof PARTS[number]

export const formatOf = (part: Part): string => {
  if (part === "skill") {
    return [
      "skills/<id>/SKILL.md, 16 KB at most:",
      "",
      "---",
      "name: <id, the name of its folder>",
      "description: <when to read it: the agent sees this line, and reads the rest when it applies>",
      "---",
      "The rules, as you would tell them to a person."
    ].join("\n")
  }
  const { file, schema } = SCHEMAS[part]
  const { definitions, schema: root } = Schema.toJsonSchemaDocument(schema)
  const said = {
    ...(asRead(root) as Json),
    ...(Object.keys(definitions).length > 0 ? { $defs: asRead(definitions) } : {})
  }
  return `${file}\n\n${JSON.stringify(said, null, 2)}`
}
