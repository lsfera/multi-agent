// How one call's values become a request body, and how an answer is cut down to the fields kept. Pure: the server and
// the checks on a saved integration share it, so what is checked is what is sent.

/** A value an argument or a fixed field carries. */
export type Scalar = string | number | boolean

/**
 * Where a value goes in a body: a field name, then field names or list positions in brackets, as forms write them
 * (`line_items[0][price_data][unit_amount]`). Names that would reach an object's prototype are refused.
 */
export const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_]{0,59}(\[([0-9]|[1-9][0-9]|[A-Za-z_][A-Za-z0-9_]{0,59})\]){0,6}$/
const UNSAFE = new Set(["__proto__", "prototype", "constructor"])

/** The parts of a path, a number for a list position; nothing when it is not one. */
export const segmentsOf = (path: string): Array<string | number> | undefined => {
  if (!FIELD_PATH.test(path)) return undefined
  const [first = ""] = path.split("[")
  const rest = [...path.matchAll(/\[([^\]]*)\]/g)].map((m) => m[1] ?? "")
  const parts = [first, ...rest].map((p) => /^[0-9]+$/.test(p) ? Number(p) : p)
  return parts.some((p) => typeof p === "string" && UNSAFE.has(p)) ? undefined : parts
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)

/**
 * A JSON body from values at their paths, or why it cannot be one: two values for one field, a field that is both a
 * value and a group, or a list with a gap.
 */
export const nest = (
  entries: ReadonlyArray<readonly [string, Scalar]>
): { ok: true; body: Record<string, unknown> } | { ok: false; reason: string } => {
  const body: Record<string, unknown> = {}
  for (const [path, value] of entries) {
    const parts = segmentsOf(path)
    if (!parts) return { ok: false, reason: `an unusable field: ${path}` }
    let at: Record<string, unknown> | unknown[] = body
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const last = i === parts.length - 1
      if ((typeof part === "number") !== Array.isArray(at)) {
        return { ok: false, reason: `${path} does not fit the others` }
      }
      const holder = at as Record<string | number, unknown>
      const here = holder[part]
      if (last) {
        if (here !== undefined) return { ok: false, reason: `two values for ${path}` }
        holder[part] = value
        break
      }
      const next = parts[i + 1]!
      if (here === undefined) holder[part] = typeof next === "number" ? [] : {}
      else if (!(Array.isArray(here) || isRecord(here))) return { ok: false, reason: `${path} does not fit the others` }
      at = holder[part] as Record<string, unknown> | unknown[]
    }
  }
  const gap = (v: unknown): boolean =>
    Array.isArray(v)
      ? Object.keys(v).length !== v.length || v.some(gap)
      : isRecord(v) && Object.values(v).some(gap)
  return gap(body) ? { ok: false, reason: "a list has a gap: its positions must start at 0" } : { ok: true, body }
}

/** The same values form encoded, each under its path, as Stripe and other form APIs read them. */
export const formOf = (entries: ReadonlyArray<readonly [string, Scalar]>) =>
  new URLSearchParams(entries.map(([path, value]) => [path, String(value)])).toString()

/** A value as sent: multiplied by its scale (an amount in units sent in cents), only when that is a whole number. */
export const scaled = (value: number, scale: number | undefined): number | undefined => {
  if (scale === undefined) return value
  const sent = value * scale
  const whole = Math.round(sent)
  return Math.abs(sent - whole) < 1e-6 && Number.isSafeInteger(whole) ? whole : undefined
}

/** A field of an answer to keep: names joined by dots. */
export const ANSWER_PATH = /^[A-Za-z0-9_]{1,60}(\.[A-Za-z0-9_]{1,60}){0,5}$/

/**
 * Only the kept fields of an answer, each under its path, so the model sees what it needs and a large answer fits. A
 * field the answer does not have is left out; an answer that is not a JSON object has nothing to keep.
 */
export const keepOf = (text: string, keep: readonly string[]): Record<string, unknown> | undefined => {
  let answer: unknown
  try {
    answer = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!isRecord(answer)) return undefined
  const kept: Record<string, unknown> = {}
  for (const path of keep) {
    let at: unknown = answer
    for (const name of path.split(".")) at = isRecord(at) && Object.hasOwn(at, name) ? at[name] : undefined
    if (at !== undefined) kept[path] = at
  }
  return kept
}
