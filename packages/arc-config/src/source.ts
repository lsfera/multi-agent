import { Data, Effect, Option, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

// Configuration documents (scopes.json, jobs/*.job.json) by logical name, so where they are kept is a deployment choice.
// Readers decode what they get: a provider is not trusted to return well-formed documents.

export class ConfigSourceError extends Data.TaggedError("ConfigSourceError")<{
  readonly document: string
  readonly reason: "unreadable" | "not_json"
}> {
  override get message() {
    return `config ${this.document}: ${this.reason}`
  }
}

export interface ConfigSource {
  /** The document's text. None when there is no such document. */
  read(name: string): Effect.Effect<Option.Option<string>, ConfigSourceError>
  /** Names of the documents in a folder, without the folder, sorted. Empty when the folder is not configured. */
  list(folder: string): Effect.Effect<readonly string[], ConfigSourceError>
}

export interface FileLocations {
  /** Path of each single document, by name. */
  documents: Record<string, string>
  /** Directory of each folder, by name. */
  folders: Record<string, string>
}

export const fileConfig = (at: FileLocations): ConfigSource => {
  const pathOf = (name: string) => {
    const [folder, file, ...rest] = name.split("/")
    if (file === undefined) return at.documents[name]
    const dir = at.folders[folder!]
    return dir && rest.length === 0 && file !== ".." ? join(dir, file) : undefined
  }
  return {
    read: (name) => {
      const path = pathOf(name)
      if (!path) return Effect.succeedNone
      return Effect.tryPromise({
        try: () =>
          readFile(path, "utf8").then(Option.some, (e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return Option.none<string>()
            throw e
          }),
        catch: () => new ConfigSourceError({ document: name, reason: "unreadable" })
      })
    },
    // A folder that was pointed at and is not there is a mistake, not an empty folder.
    list: (folder) => {
      const dir = at.folders[folder]
      if (!dir) return Effect.succeed([])
      return Effect.tryPromise({
        try: async () => (await readdir(dir)).sort(),
        catch: () => new ConfigSourceError({ document: folder, reason: "unreadable" })
      })
    }
  }
}

/** Documents held in memory, by name (`scopes.json`, `jobs/x.job.json`). */
export const staticConfig = (documents: Record<string, string>): ConfigSource => ({
  read: (name) => Effect.succeed(Option.fromNullishOr(Object.hasOwn(documents, name) ? documents[name] : undefined)),
  list: (folder) =>
    Effect.succeed(
      Object.keys(documents)
        .filter((n) => n.startsWith(`${folder}/`))
        .map((n) => n.slice(folder.length + 1))
        .sort()
    )
})

const Bundle = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))

/** Every document in one JSON object, `{ "<name>": <document> }`: for deployments that can only set variables. */
export const bundleConfig = (json: string) =>
  Schema.decodeUnknownEffect(Bundle)(json).pipe(
    Effect.mapError(() => new ConfigSourceError({ document: "PLATFORM_CONFIG", reason: "not_json" })),
    Effect.map((bundle) =>
      staticConfig(Object.fromEntries(Object.entries(bundle).map(([name, doc]) => [name, JSON.stringify(doc)])))
    )
  )
