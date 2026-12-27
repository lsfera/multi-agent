export const isVersion = (value: unknown): value is string => typeof value === "string" && value.startsWith("sha256:")

/** A version hash shortened for reading. Anything else is left as it is. */
export const short = (value: string) => isVersion(value) ? value.slice(7, 19) : value
