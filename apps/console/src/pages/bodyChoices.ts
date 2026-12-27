// What an administrator decides about each value of an operation's body: offer it to the agent under a flat name, fix
// it for every call, or leave it out. Pure, so it is tested without a browser.
import type { ApiPreview } from "@agent-platform/contracts"

export type BodyField = NonNullable<ApiPreview["operations"][number]["fields"]>[number]
export type Use = "offered" | "fixed" | "left"
export type Scale = 10 | 100 | 1000
type Scalar = string | number | boolean

export interface FieldChoice {
  use: Use
  /** The name the agent sees, when offered. */
  name: string
  /** Offered as required, even when the API can do without it. */
  required: boolean
  /** Units the agent gives, sent multiplied: an amount in dollars sent in cents has 100. */
  scale?: Scale
  /** The fixed value as typed. */
  value: string
  /** What the agent is told of it instead of the document's words. */
  description?: string
}

const NAME = /^[A-Za-z0-9_.-]{1,60}$/

/** The last name in a field's path (`unit_amount` for `line_items[0][price_data][unit_amount]`). */
export const nameOf = (field: string) => {
  const names = field.split(/[[\]]+/).filter((p) => p !== "" && !/^[0-9]+$/.test(p))
  return names.at(-1) ?? field
}

/** As the API offers them unless told otherwise: its top level values offered, nested ones left out. */
export const defaultChoices = (fields: readonly BodyField[]): Record<string, FieldChoice> =>
  Object.fromEntries(fields.map((f) => [
    f.field,
    {
      use: f.field.includes("[") ? "left" : "offered",
      name: nameOf(f.field),
      required: f.required,
      value: ""
    } satisfies FieldChoice
  ]))

/** A typed fixed value, read as the field's kind; nothing when it is not one. */
export const fixedValue = (f: BodyField, text: string): Scalar | undefined => {
  if (f.type === "boolean") return text === "true" ? true : text === "false" ? false : undefined
  if (f.type === "string") return f.enum && !f.enum.includes(text) ? undefined : text
  const n = text.trim() === "" ? Number.NaN : Number(text)
  return Number.isFinite(n) && (f.type === "number" || Number.isInteger(n)) ? n : undefined
}

export interface BodyPayload {
  arguments: Array<{ field: string; name: string; required?: true; scale?: Scale; description?: string }>
  fixed: Array<{ field: string; value: Scalar }>
}

/** What is sent for one operation's body, or what is wrong with it. The API checks again what the API needs. */
export const payloadOf = (
  fields: readonly BodyField[],
  choices: Record<string, FieldChoice>
): BodyPayload | { problem: string } => {
  const out: BodyPayload = { arguments: [], fixed: [] }
  for (const f of fields) {
    const c = choices[f.field]
    if (!c || c.use === "left") continue
    if (c.use === "fixed") {
      const value = fixedValue(f, c.value)
      if (value === undefined) {
        return { problem: `${f.field} needs a ${f.type}${f.enum ? ` (${f.enum.join(", ")})` : ""}` }
      }
      out.fixed.push({ field: f.field, value })
      continue
    }
    if (!NAME.test(c.name)) return { problem: `${f.field}: a name is letters, digits, "_", "." or "-"` }
    out.arguments.push({
      field: f.field,
      name: c.name,
      ...(c.required ? { required: true as const } : {}),
      ...(c.scale ? { scale: c.scale } : {}),
      ...(c.description ? { description: c.description } : {})
    })
  }
  const names = out.arguments.map((a) => a.name)
  const twice = names.find((n, i) => names.indexOf(n) !== i)
  return twice ? { problem: `two values are offered as ${twice}` } : out
}

/** The answer fields typed as a list: separated by commas or spaces. */
export const keepOf = (text: string) => text.split(/[\s,]+/).filter(Boolean)
