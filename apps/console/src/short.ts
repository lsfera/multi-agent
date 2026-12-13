/** A version hash shortened for reading. Anything else is left as it is. */
export const short = (value: string) => value.startsWith("sha256:") ? value.slice(7, 19) : value
