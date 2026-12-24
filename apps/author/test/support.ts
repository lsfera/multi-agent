import { Effect } from "effect"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterAll } from "vitest"
import type { AuthorError } from "../src/errors"

const made: string[] = []
afterAll(() => Promise.all(made.map((d) => rm(d, { recursive: true, force: true }))))
export const temporary = async () => {
  const dir = await mkdtemp(join(tmpdir(), "author-"))
  made.push(dir)
  return dir
}

export const ok = <A>(e: Effect.Effect<A, AuthorError>) => Effect.runPromise(e)
export const refusal = (e: Effect.Effect<unknown, AuthorError>) =>
  Effect.runPromise(Effect.flip(e)).then((x) => x.reason)

/** Writes files by their path in a folder. */
export const write = async (folder: string, files: Readonly<Record<string, string>>) => {
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true })
    await writeFile(join(folder, path), text)
  }
}
/** Changes one JSON file. */
export const change = async (path: string, over: (old: any) => unknown) =>
  writeFile(path, JSON.stringify(over(JSON.parse(await readFile(path, "utf8")))))

/** The files of the guide's example: each block says after its language which file it is. */
export const guideExample = (guide: string): Record<string, string> =>
  Object.fromEntries(
    [...guide.matchAll(/^```(?:json|markdown|python) (\S+)\n([\s\S]*?)^```$/gm)].map((m) => [m[1]!, m[2]!])
  )
