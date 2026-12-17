// The input an outside caller sends to start a job: a webhook's event, or an A2A message.

const DEFAULT_MAX_STRING = 500

export interface InputShape {
  readonly input: Readonly<Record<string, "string" | "number" | "boolean">>
  readonly maxStringLength?: number | undefined
}

/** Takes the declared fields, with their declared types; anything else is dropped. Undefined: one is missing or wrong. */
export const inputFrom = (
  shape: InputShape,
  data: Record<string, unknown>
): Record<string, string | number | boolean> | undefined => {
  const out: Record<string, string | number | boolean> = {}
  const maxString = shape.maxStringLength ?? DEFAULT_MAX_STRING
  for (const [name, type] of Object.entries(shape.input)) {
    const v = data[name]
    if (typeof v !== type) return undefined
    if (typeof v === "string" && v.length > maxString) return undefined
    if (typeof v === "number" && !Number.isFinite(v)) return undefined
    out[name] = v as string | number | boolean
  }
  return out
}
