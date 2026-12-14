// Small pure helpers shared by the runtime and the packages built on it.

/** The first `max` UTF-16 code units, or one fewer rather than half of a character that takes two. */
export const cutAt = (s: string, max: number): string =>
  s.length <= max ? s : s.slice(0, /[\ud800-\udbff]/.test(s.charAt(max - 1)) ? max - 1 : max)

/** `{ [key]: value }`, or nothing when there is no value: for optional fields under `exactOptionalPropertyTypes`. */
export const optional = <K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } =>
  (value === undefined ? {} : { [key]: value }) as { [P in K]?: V }
