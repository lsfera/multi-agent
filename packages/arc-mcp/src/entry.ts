import { SecretName } from "@agent-platform/arc-config"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { Data, Effect, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { type Manifest, ManifestSchema, Slug } from "./manifest"

// A catalog entry is a folder in mcp-catalog/: what gets installed (entry.json), how the server is configured, what
// agents may see of it (manifest.json) and an optional database seed. Reviewing that folder is the sign-off.
// A hosted entry is a server someone else runs: entry.json gives its address and the key it takes, and nothing is
// installed. The same manifest and the same checks on connecting apply.

const Pinned = Schema.String.check(Schema.isPattern(/^[a-z0-9./_:-]+@sha256:[a-f0-9]{64}$/i))
const Variable = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]*$/))
const FileName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]*$/))
const Port = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThan(65536))

/**
 * What an installed server may reach. `closed`: what is put on that network, which is its callers, the token
 * issuer and the other installed servers. `open`: also the internet, and with it whatever else the machine it runs on
 * can reach. `platform`: the platform's own network, where the database is.
 */
export const NetworkKindSchema = Schema.Literals(["closed", "open", "platform"])
export type NetworkKind = typeof NetworkKindSchema.Type

const common = {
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
  assessment: Schema.Array(Schema.String)
}

/** Plain http only to this machine: a key is never sent in the clear across a network. */
export const hostedUrlProblem = (url: string): string | undefined => {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return "not a URL"
  }
  if (u.username || u.password || u.hash) return "no user, password or fragment in the address"
  if (u.protocol === "https:") return undefined
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)
    ? undefined
    : "https only (plain http to localhost for development)"
}

export const HostedEntrySchema = Schema.Struct({
  ...common,
  hosted: Schema.Struct({
    /** The server's MCP endpoint. */
    url: Schema.String.check(Schema.makeFilter(hostedUrlProblem)),
    /**
     * The key it takes, sent as a bearer token: a slot bound in the console like any other secret, read from the
     * SecretStore on every connection. Absent: the server takes no key.
     */
    key: Schema.optional(Schema.Struct({
      slot: Schema.String.check(Schema.isPattern(/^mcp\.[a-z0-9-]+\.[a-z0-9-]+$/)),
      defaultName: SecretName,
      description: Schema.String
    }))
  })
})
export type HostedEntry = typeof HostedEntrySchema.Type

export const InstalledEntrySchema = Schema.Struct({
  ...common,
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
  /** A file of the entry put into the image. Without one the image runs as it is. */
  config: Schema.optional(Schema.Struct({ file: FileName, path: Schema.NonEmptyString })),
  /** `closed` when the entry does not say. */
  network: Schema.optional(NetworkKindSchema),
  /** For a server that needs more than the usual (`confinementOf`). */
  limits: Schema.optional(Schema.Struct({
    memoryMb: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(32), Schema.isLessThanOrEqualTo(4096))
    ),
    cpus: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(4)))
  })),
  /** Secrets the server needs, by environment variable. Values never appear in the catalog. */
  secrets: Schema.Record(
    Variable,
    Schema.Struct({ slot: Schema.NonEmptyString, defaultName: SecretName, description: Schema.String })
  ),
  /** SQL applied with psql before the server starts. Variables are read with `\getenv`. */
  seed: Schema.optional(Schema.Struct({ file: FileName, variables: Schema.Record(Variable, Schema.NonEmptyString) }))
})
export type InstalledEntry = typeof InstalledEntrySchema.Type

/** What an installed server is held to: said in the entry, or the usual. Shown to whoever grants it. */
export const confinementOf = (entry: InstalledEntry) => ({
  network: entry.network ?? "closed" as const,
  memoryMb: entry.limits?.memoryMb ?? 256,
  cpus: entry.limits?.cpus ?? 0.5
})

export const EntrySchema = Schema.Union([InstalledEntrySchema, HostedEntrySchema])
export type Entry = typeof EntrySchema.Type

/** The slots of the secrets an entry needs bound before it is granted: the installed server's, or the hosted key. */
export const secretSlotsOf = (entry: Entry): ReadonlyArray<{ slot: string; description: string }> =>
  "hosted" in entry
    ? entry.hosted.key ? [{ slot: entry.hosted.key.slot, description: entry.hosted.key.description }] : []
    : Object.values(entry.secrets).map((x) => ({ slot: x.slot, description: x.description }))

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
    const raw = yield* json("entry.json")
    // Which kind it is decides the schema, so a mistake is named against the right one.
    const hosted = typeof raw === "object" && raw !== null && "hosted" in raw
    const entry = yield* Schema.decodeUnknownEffect(hosted ? HostedEntrySchema : InstalledEntrySchema)(raw, strict)
      .pipe(Effect.mapError((e) => bad(`entry.json: ${e.message}`)))
    const manifest = yield* Schema.decodeUnknownEffect(ManifestSchema)(yield* json("manifest.json"), strict).pipe(
      Effect.mapError((e) => bad(`manifest.json: ${e.message}`))
    )
    if (entry.id !== id || manifest.server.id !== id) return yield* Effect.fail(bad("ids differ from the folder name"))
    if ("hosted" in entry) {
      const content: CatalogContent = { entry, manifest, config: null, seed: null }
      return { kind: "hosted", entry, manifest, content, hash: canonicalHash(content) } satisfies LoadedEntry
    }
    const config = entry.config ? yield* read(entry.config.file) : undefined
    const seed = entry.seed ? yield* read(entry.seed.file) : undefined
    /** Everything a review covers. A grant is bound to it. */
    const content: CatalogContent = { entry, manifest, config: config ?? null, seed: seed ?? null }
    return {
      kind: "installed",
      entry,
      manifest,
      config,
      seed,
      content,
      hash: canonicalHash(content)
    } satisfies LoadedEntry
  })

/** Everything a review of an entry covers, as hashed: what a grant and a release are bound to. */
export interface CatalogContent {
  entry: Entry
  manifest: Manifest
  config: string | null
  seed: string | null
}
export const CatalogContentSchema = Schema.Struct({
  entry: EntrySchema,
  manifest: ManifestSchema,
  config: Schema.NullOr(Schema.String),
  seed: Schema.NullOr(Schema.String)
})

export type LoadedEntry =
  | {
    kind: "installed"
    entry: InstalledEntry
    manifest: Manifest
    config: string | undefined
    seed: string | undefined
    content: CatalogContent
    hash: string
  }
  | { kind: "hosted"; entry: HostedEntry; manifest: Manifest; content: CatalogContent; hash: string }
export type InstalledLoadedEntry = Extract<LoadedEntry, { kind: "installed" }>

/** An entry the installer runs. A hosted one has nothing to install. */
export const loadInstalledEntry = (root: string, id: string) =>
  Effect.flatMap(loadEntry(root, id), (loaded) =>
    loaded.kind === "installed"
      ? Effect.succeed(loaded)
      : Effect.fail(new InvalidEntry({ entry: id, reason: "it is hosted elsewhere: there is nothing to install" })))
