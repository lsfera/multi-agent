import { Effect, Schema } from "effect"

// What a connector lets out of a row: the declared fields, with the declared types. Built once from the declaration.

/** One declared field of a result row. Required unless `required: false`: a null or missing optional value is left out. */
export const ResultFieldSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  required: Schema.optional(Schema.Boolean)
})
export type ResultField = typeof ResultFieldSchema.Type

const TYPES = { string: Schema.String, number: Schema.Number, boolean: Schema.Boolean } as const

/**
 * A decoder for one row. A missing, null or mistyped required field fails; a field nobody declared is dropped, not
 * rejected.
 */
export const rowDecoder = (fields: Readonly<Record<string, ResultField>>) => {
  const schema = Schema.Struct(Object.fromEntries(
    Object.entries(fields).map(([name, f]) => [
      name,
      f.required === false ? Schema.optional(Schema.NullOr(TYPES[f.type])) : TYPES[f.type]
    ])
  ))
  const decode = Schema.decodeUnknownEffect(schema)
  return (row: unknown): Effect.Effect<Record<string, unknown>, Schema.SchemaError> =>
    Effect.map(decode(row), (kept) => Object.fromEntries(Object.entries(kept).filter(([, v]) => v != null)))
}
