// The input an outside caller sends to start a job: a webhook's event, or an A2A message.

const DEFAULT_MAX_STRING = 500

/** The body as text, read no further than `max` bytes. */
export const readCapped = async (
  req: Pick<Request, "body" | "headers">,
  max: number
): Promise<string | "too_large"> => {
  const declared = Number(req.headers.get("content-length") ?? 0)
  if (declared > max) return "too_large"
  const reader = req.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > max) {
      void reader.cancel()
      return "too_large"
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString("utf8")
}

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
