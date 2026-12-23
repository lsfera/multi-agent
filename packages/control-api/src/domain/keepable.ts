/** Deeper than any real document: what follows walks it by calling itself. */
const MAX_DEPTH = 100
const UNSTORABLE = /\0|\p{Surrogate}/u

/** Why this value, read from JSON, could not be kept: the database holds no NUL and no half of a character. */
export const unkeepable = (value: unknown, depth = 0): string | undefined => {
  if (depth > MAX_DEPTH) return `is nested more than ${MAX_DEPTH} deep`
  if (typeof value === "string") {
    return UNSTORABLE.test(value) ? "holds a character that cannot be stored" : undefined
  }
  if (value === null || typeof value !== "object") return undefined
  for (const [key, inner] of Object.entries(value)) {
    const problem = unkeepable(key) ?? unkeepable(inner, depth + 1)
    if (problem) return problem
  }
  return undefined
}
