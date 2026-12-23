import { Effect } from "effect"
import { ZipEntry } from "node:zlib"
import { InvalidPack, parsePack } from "./packs"

// A pack as one file: a zip of its folder, uploaded by a tenant admin. The folder is what is written and reviewed, the
// zip is how it travels, so the same folder is the same pack, whichever way it came. The file is input from outside:
// it is read in memory within limits, and nothing of it is written to disk. (Node's zip reader is marked experimental;
// pack-file.test.ts says what is relied on.)

/** The most a file may hold once unpacked. How large the file itself may be is the edge's (edge/app.ts). */
const MAX_UNPACKED = 4 * 1024 * 1024
const MAX_FILES = 200

/** What macOS adds to every zip it makes. It is not the author's, so it is neither a part nor a mistake. */
const addedByMacOs = (name: string) => name.startsWith("__MACOSX/") || /(^|\/)\.DS_Store$/.test(name)

/** Zipping the folder rather than what is in it puts all of it under the folder's name. */
const enclosingFolder = (names: readonly string[]): string => {
  const first = names[0]?.split("/")[0]
  return first !== undefined && !names.includes("pack.json") && names.every((n) => n.startsWith(`${first}/`))
    ? `${first}/`
    : ""
}

const readZip = async (file: Uint8Array): Promise<ReadonlyMap<string, string>> => {
  const entries: ZipEntry[] = []
  let size = 0
  for (const entry of ZipEntry.read(file)) {
    if (entry.isDirectory || addedByMacOs(entry.name)) continue
    // A link could name anything, and an unpacked size is only what the file says: `content` holds it to that.
    if (entry.isSymlink) throw new Error(`${entry.name} is not a plain file`)
    if (entries.push(entry) > MAX_FILES) throw new Error(`the file holds more than ${MAX_FILES} files`)
    if ((size += entry.size) > MAX_UNPACKED) throw new Error("the file is larger than 4 MiB unpacked")
  }
  const folder = enclosingFolder(entries.map((e) => e.name))
  const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  const texts = new Map<string, string>()
  for (const entry of entries) {
    const path = entry.name.slice(folder.length)
    if (texts.has(path)) throw new Error(`the file holds ${path} twice`)
    const content = await entry.content({ maxSize: MAX_UNPACKED }).catch((e: unknown) => {
      throw new Error(`${path} cannot be read: ${e instanceof Error ? e.message : String(e)}`)
    })
    try {
      texts.set(path, utf8.decode(content))
    } catch {
      throw new Error(`${path} is not text`)
    }
  }
  return texts
}

/** The id a pack gives itself: a zip has no folder whose name could say it. What is wrong with it, `parsePack` says. */
const idIn = (manifest: string | undefined): string => {
  try {
    const { id } = JSON.parse(manifest ?? "") as { id?: unknown }
    return typeof id === "string" ? id : ""
  } catch {
    return ""
  }
}

/** The pack in an uploaded file, held to every rule a pack in git is. */
export const packFromZip = (file: Uint8Array) =>
  Effect.gen(function*() {
    const texts = yield* Effect.tryPromise({
      try: () => readZip(file),
      catch: (e) => new InvalidPack({ pack: "the file", reason: e instanceof Error ? e.message : String(e) })
    })
    return yield* parsePack(idIn(texts.get("pack.json")), texts)
  })
