import { Data, Effect, Option, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"

// Configuration documents (scopes.json, tenants/acme/jobs/*.job.json) by logical name, so where they are kept is a
// deployment choice. Readers decode what they get: a provider is not trusted to return well-formed documents.

/** The repository's folders of tenants. */
export const tenantsRoot = new URL("../../../tenants", import.meta.url).pathname

/** Where one tenant's own documents of a kind are. What is there is nobody else's. */
export const tenantFolder = (tenant: string, kind: "agents" | "jobs") => `tenants/${tenant}/${kind}`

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
  /**
   * What is directly in a folder, documents and folders, by name and sorted. Empty when the folder is not configured, or
   * when it is one inside another that is and does not have it.
   */
  list(folder: string): Effect.Effect<readonly string[], ConfigSourceError>
}

export interface FileLocations {
  /** Path of each single document, by name. */
  documents: Record<string, string>
  /** Directory of each outermost folder, by name. */
  folders: Record<string, string>
}

export const fileConfig = (at: FileLocations): ConfigSource => {
  const inFolders = (name: string) => {
    const [folder, ...rest] = name.split("/")
    const dir = at.folders[folder!]
    return dir && rest.every((part) => !["", ".", ".."].includes(part)) ? join(dir, ...rest) : undefined
  }
  const pathOf = (name: string) => name.includes("/") ? inFolders(name) : at.documents[name]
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
    // A folder that was pointed at and is not there is a mistake, not an empty folder. One inside it may be missing.
    list: (folder) => {
      const dir = inFolders(folder)
      if (!dir) return Effect.succeed([])
      return Effect.tryPromise({
        try: async () => {
          await readdir(at.folders[folder.split("/")[0]!]!)
          return await readdir(dir).then((names) => names.sort(), (e: NodeJS.ErrnoException) => {
            if (e.code === "ENOENT") return []
            throw e
          })
        },
        catch: () => new ConfigSourceError({ document: folder, reason: "unreadable" })
      })
    }
  }
}

/** What is directly in a folder, from the names of every document. */
export const directlyIn = (folder: string, names: readonly string[]) =>
  [
    ...new Set(
      names.filter((n) => n.startsWith(`${folder}/`)).map((n) => n.slice(folder.length + 1).split("/")[0]!)
    )
  ].sort()

/** Documents held in memory, by name (`scopes.json`, `jobs/x.job.json`). */
export const staticConfig = (documents: Record<string, string>): ConfigSource => ({
  read: (name) => Effect.succeed(Option.fromNullishOr(Object.hasOwn(documents, name) ? documents[name] : undefined)),
  list: (folder) => Effect.succeed(directlyIn(folder, Object.keys(documents)))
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
