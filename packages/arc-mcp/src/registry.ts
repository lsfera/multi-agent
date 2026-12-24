import { Data, Effect, Schema } from "effect"
import type { NetworkKind } from "./entry"

// Drafts a catalog entry from the official MCP Registry (preview API). The answer is untrusted: it is decoded, and the
// draft cannot be installed until a person has pinned the image and reviewed the rest.

const REGISTRY = "https://registry.modelcontextprotocol.io/v0/servers"

export class RegistryLookupError extends Data.TaggedError("RegistryLookupError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const SearchSchema = Schema.Struct({
  servers: Schema.Array(Schema.Struct({
    server: Schema.Struct({
      name: Schema.String,
      description: Schema.optional(Schema.String),
      version: Schema.String,
      packages: Schema.optional(Schema.Array(Schema.Struct({
        registryType: Schema.String,
        identifier: Schema.String
      })))
    })
  }))
})

export const template = (id: string) => ({
  id,
  title: id,
  publisher: "TODO",
  description: "TODO",
  license: "TODO",
  source: { kind: "manual" as "manual" | "registry", name: undefined as string | undefined, url: undefined },
  version: "TODO",
  image: "TODO@sha256:TODO",
  port: 5000,
  args: [] as string[],
  env: {},
  config: { file: "config.yaml", path: "/etc/server/config.yaml" },
  // The default, written out so that whoever reviews the entry sees there is a choice.
  network: "closed" as NetworkKind,
  secrets: {},
  assessment: [] as string[]
})

export const draftFromRegistry = (name: string, id: string, fetchImpl: typeof fetch = fetch) =>
  Effect.gen(function*() {
    const fail = (reason: string) => new RegistryLookupError({ reason })
    const body = yield* Effect.tryPromise({
      try: async (signal) => {
        const res = await fetchImpl(`${REGISTRY}?search=${encodeURIComponent(name)}&limit=100`, { signal })
        if (!res.ok) throw new Error(String(res.status))
        return await res.json() as unknown
      },
      catch: () => fail("the registry did not answer")
    })
    const found = yield* Schema.decodeUnknownEffect(SearchSchema)(body).pipe(
      Effect.mapError(() => fail("unexpected answer from the registry"))
    )
    const server = found.servers.map((s) => s.server).filter((s) => s.name === name).at(-1)
    if (!server) return yield* Effect.fail(fail(`${name} is not in the registry`))
    const oci = server.packages?.find((p) => p.registryType === "oci")
    const draft = template(id)
    const [publisher = server.name] = server.name.split("/")
    return {
      ...draft,
      title: server.name,
      publisher,
      description: server.description ?? "TODO",
      source: { kind: "registry" as const, name: server.name, url: REGISTRY },
      version: server.version,
      image: oci ? `${oci.identifier}@sha256:TODO` : draft.image
    }
  })
