import { SecretName } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Data, Effect, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { ManifestSchema, Slug } from "./manifest"

// A catalog entry is a folder in mcp-catalog/: what gets installed (entry.json), how the server is configured, what
// agents may see of it (manifest.json) and an optional database seed. Reviewing that folder is the sign-off.

const Pinned = Schema.String.check(Schema.isPattern(/^[a-z0-9./_:-]+@sha256:[a-f0-9]{64}$/i))
const Variable = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/))
const FileName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))
const Port = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThan(65536))

export const EntrySchema = Schema.Struct({
  id: Slug,
  title: Schema.NonEmptyString,
  publisher: Schema.NonEmptyString,
  description: Schema.String,
  license: Schema.NonEmptyString,
  source: Schema.Struct({
    kind: Schema.Literals(["manual", "registry"]),
    name: Schema.optional(Schema.String),
    url: Schema.optional(Schema.String)
  }),
  version: Schema.NonEmptyString,
  /** Always by digest: a tag can be moved after the review. */
  image: Pinned,
  port: Port,
  /**
   * The server takes only tokens from the deployment's OIDC issuer (`MCP_OIDC_ISSUER`). Its configuration reads the
   * issuer and audience from `MCP_OIDC_ISSUER` and `MCP_OIDC_AUDIENCE`, which the installer sets.
   */
  auth: Schema.optional(Schema.Literal("oidc")),
  /** `{{host}}` becomes `<container name>:<port>`. */
  args: Schema.Array(Schema.String),
  env: Schema.Record(Variable, Schema.String),
  config: Schema.Struct({ file: FileName, path: Schema.NonEmptyString }),
  /** Secrets the server needs, by environment variable. Values never appear in the catalog. */
  secrets: Schema.Record(
    Variable,
    Schema.Struct({ slot: Schema.NonEmptyString, defaultName: SecretName, description: Schema.String })
  ),
  /** SQL applied with psql before the server starts. Variables are read with `\getenv`. */
  seed: Schema.optional(Schema.Struct({ file: FileName, variables: Schema.Record(Variable, Schema.NonEmptyString) })),
  assessment: Schema.Array(Schema.String)
})
export type Entry = typeof EntrySchema.Type

export class InvalidEntry extends Data.TaggedError("InvalidEntry")<{
  readonly entry: string
  readonly reason: string
}> {
  override get message() {
    return `${this.entry}: ${this.reason}`
  }
}

export class CatalogUnreadable extends Data.TaggedError("CatalogUnreadable")<{
  readonly path: string
  readonly cause?: unknown
}> {}

/** The ids of a catalog's entries: its folders. A file beside them, such as a README, is not an entry. */
export const entryIds = (root: string) =>
  Effect.tryPromise({
    try: async () =>
      (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(),
    catch: (cause) => new CatalogUnreadable({ path: root, cause })
  })

const strict = { onExcessProperty: "error" } as const

export const loadEntry = (root: string, id: string) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new InvalidEntry({ entry: id, reason })
    yield* Schema.decodeUnknownEffect(Slug)(id).pipe(Effect.mapError(() => bad("not a catalog entry id")))
    const read = (file: string) =>
      Effect.tryPromise({
        try: () => readFile(join(root, id, file), "utf8"),
        catch: () => bad(`cannot read ${file}`)
      })
    const json = (file: string) =>
      Effect.flatMap(
        read(file),
        (text) => Effect.try({ try: () => JSON.parse(text) as unknown, catch: () => bad(`${file} is not JSON`) })
      )
    const entry = yield* Schema.decodeUnknownEffect(EntrySchema)(yield* json("entry.json"), strict).pipe(
      Effect.mapError((e) => bad(`entry.json: ${e.message}`))
    )
    const manifest = yield* Schema.decodeUnknownEffect(ManifestSchema)(yield* json("manifest.json"), strict).pipe(
      Effect.mapError((e) => bad(`manifest.json: ${e.message}`))
    )
    if (entry.id !== id || manifest.server.id !== id) return yield* Effect.fail(bad("ids differ from the folder name"))
    const config = yield* read(entry.config.file)
    const seed = entry.seed ? yield* read(entry.seed.file) : undefined
    /** Everything a review covers. A grant is bound to it. */
    const hash = canonicalHash({ entry, manifest, config, seed: seed ?? null })
    return { entry, manifest, config, seed, hash }
  })
export type LoadedEntry = Effect.Success<ReturnType<typeof loadEntry>>
