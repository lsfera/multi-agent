import { ClassificationSchema, ParamSpecSchema, ResultFieldSchema } from "@agent-platform/arc-runtime"
import { Data, Effect, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

// A data source is a folder in db-catalog/. source.json holds every query an agent can run against it, with the policy
// attributes of each: reviewing that file is the sign-off. It says nothing about where the database is or who logs in;
// both come from the connection string bound to the tenant, team or job.

const Id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/))

const QuerySchema = Schema.Struct({
  /** Name in the tool catalog, the one a spec lists: `<source>.<something>`. */
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,60}$/)),
  description: Schema.NonEmptyString,
  classification: ClassificationSchema,
  capability: Schema.NonEmptyString,
  parameters: Schema.Record(Schema.String, ParamSpecSchema),
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  /** One SELECT, without a trailing semicolon. */
  sql: Schema.NonEmptyString,
  /** Which parameter fills `$1`, `$2`, ... */
  args: Schema.Array(Schema.String),
  /** Rows come back under `key`, with these columns only. The SQL has to produce these types. */
  result: Schema.Struct({
    key: Schema.NonEmptyString,
    fields: Schema.Record(Schema.String, ResultFieldSchema)
  })
})

export const SourceSchema = Schema.Struct({
  id: Id,
  title: Schema.NonEmptyString,
  description: Schema.String,
  queries: Schema.Array(QuerySchema).check(Schema.isMinLength(1))
})
export type Source = typeof SourceSchema.Type
export type Query = typeof QuerySchema.Type

export class InvalidSource extends Data.TaggedError("InvalidSource")<{
  readonly source: string
  readonly reason: string
}> {
  override get message() {
    return `${this.source}: ${this.reason}`
  }
}

/** What a schema cannot say: the names belong to the source, and `args` uses each parameter the query declares. */
const problemIn = (source: Source): string | undefined => {
  const names = new Set<string>()
  for (const q of source.queries) {
    if (!q.name.startsWith(`${source.id}.`)) return `${q.name} is not named ${source.id}.<something>`
    if (names.has(q.name)) return `${q.name} is defined twice`
    names.add(q.name)
    if (q.args.some((a) => !Object.hasOwn(q.parameters, a))) return `${q.name}: args names an unknown parameter`
    if (Object.keys(q.parameters).some((p) => !q.args.includes(p))) return `${q.name}: a parameter is not used`
    if (q.sql.trimEnd().endsWith(";")) return `${q.name}: no semicolon`
  }
  return undefined
}

export const loadSource = (root: string, id: string) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new InvalidSource({ source: id, reason })
    yield* Schema.decodeUnknownEffect(Id)(id).pipe(Effect.mapError(() => bad("not a data source id")))
    const raw = yield* Effect.tryPromise({
      try: async () => JSON.parse(await readFile(join(root, id, "source.json"), "utf8")) as unknown,
      catch: () => bad("cannot read source.json")
    })
    const source = yield* Schema.decodeUnknownEffect(SourceSchema)(raw, { onExcessProperty: "error" }).pipe(
      Effect.mapError((e) => bad(e.message))
    )
    const problem = source.id !== id ? "id differs from the folder name" : problemIn(source)
    return problem ? yield* Effect.fail(bad(problem)) : source
  })

/** The ids of the sources under a root: its folders. A file beside them, such as a README, is not one. */
export const sourceIds = (root: string) =>
  Effect.tryPromise({
    try: async () =>
      (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(),
    catch: () => new InvalidSource({ source: root, reason: "cannot read the folder of data sources (DB_CATALOG_DIR)" })
  })
