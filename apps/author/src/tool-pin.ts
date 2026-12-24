import { type InstalledEntry, InstalledEntrySchema, loadInstalledEntry } from "@agent-platform/arc-mcp"
import { Effect, Schema } from "effect"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { AuthorError, files, messageOf, refuse } from "./errors"
import { exists, TODO } from "./pack"
import { type CheckOptions, checkTool } from "./tool"
import { readTool, refuseTool } from "./tool-folder"

// The last step of a tool: from an image in a registry to an entry of the catalog, which is what the platform installs
// from. It is a change to files, to be reviewed as any other: it is granted to nobody until a tenant admin does so.

const FILES = ["entry.json", "manifest.json"]
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`

/** The entry of the catalog this one would replace, or nothing. Another kind of entry is not replaced. */
const replaced = (catalog: string, entry: InstalledEntry) =>
  Effect.gen(function*() {
    const folder = join(catalog, entry.id)
    if (!(yield* exists(folder))) return undefined
    const others = (yield* files(`cannot read ${folder}`, () => readdir(folder))).filter((f) => !FILES.includes(f))
    if (others.length > 0) {
      return yield* refuse(`${folder} also holds ${others.join(", ")}: it is an entry of another kind, and stays`)
    }
    const { entry: before } = yield* loadInstalledEntry(catalog, entry.id).pipe(
      Effect.mapError((e) => new AuthorError({ reason: `${folder} cannot be replaced: ${messageOf(e)}` }))
    )
    // Who granted 1.0.0 saw one image under that name. Another one is another version, for everyone to see.
    if (before.version === entry.version && before.image !== entry.image) {
      return yield* refuse(
        `${entry.id} ${entry.version} is in the catalog with another image: give the tool another version, in `
          + "entry.json and manifest.json"
      )
    }
    return before
  })

/** Tries an image as `check-tool` does, and writes it into the catalog by its digest, with the tool's manifest. */
export const pinTool = (
  folder: string,
  image: string,
  { catalog, ...check }: Omit<CheckOptions, "image"> & { readonly catalog: string }
) =>
  Effect.gen(function*() {
    const { entry: own, manifest } = yield* readTool(folder)
    const entry = yield* Schema.decodeUnknownEffect(InstalledEntrySchema)({ ...own, image }).pipe(
      Effect.mapError(() =>
        new AuthorError({
          reason: `name the image by its digest, as <registry>/<name>@sha256:<64 digits>, not ${image}`
        })
      )
    )
    const open = (["publisher", "license", "description"] as const).filter((k) => own[k].includes(TODO))
    if (open.length > 0) {
      return yield* refuseTool(folder, open.map((k) => `entry.json still says ${TODO} for ${k}`))
    }
    const before = yield* replaced(catalog, entry)
    const said = yield* checkTool(folder, { ...check, image })
    const to = join(catalog, entry.id)
    yield* files(`cannot write ${to}`, async () => {
      await mkdir(to, { recursive: true })
      await writeFile(join(to, "entry.json"), json(entry))
      await writeFile(join(to, "manifest.json"), json(manifest))
    })
    // Read back as the platform will read it.
    yield* loadInstalledEntry(catalog, entry.id).pipe(
      Effect.mapError((e) => new AuthorError({ reason: `${to} was written, and cannot be read: ${messageOf(e)}` }))
    )
    return [
      said,
      "",
      before === undefined
        ? `Wrote ${to}: a new entry of the catalog.`
        : `Wrote ${to}, in place of version ${before.version}. Who has it must be granted this one, and jobs admitted again.`,
      "Have it reviewed with the tool's code. Then a tenant admin grants it in the console."
    ].join("\n")
  })
