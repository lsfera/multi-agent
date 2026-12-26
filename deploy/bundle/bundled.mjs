// Bundling makes one file of many packages, and whoever looks for a vulnerable one in the image then finds none: a scanner
// goes by the package.json of each. So each bundle comes with those, down to a name and a version.
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** Writes `<out>/<name>@<version>/package.json` for every package that one of `files` (absolute paths) is of. Says how many. */
export const keepNames = async (files, out) => {
  const folders = new Set(files.flatMap((file) => /^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/.exec(file)?.[0] ?? []))
  const packages = new Map()
  for (const folder of folders) {
    const { name, version, license } = JSON.parse(await readFile(join(folder, "package.json"), "utf8"))
    if (!name || !version) throw new Error(`${folder} does not say which package it is`)
    packages.set(`${name}@${version}`, { name, version, license })
  }
  for (const [id, is] of packages) {
    await mkdir(join(out, id), { recursive: true })
    await writeFile(join(out, id, "package.json"), JSON.stringify(is) + "\n")
  }
  return packages.size
}
