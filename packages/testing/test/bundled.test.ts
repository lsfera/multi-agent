import { execFile } from "node:child_process"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, expect, it } from "vitest"

// An image holds one file made of many packages. What is known to be wrong with one of them is found by its package.json,
// which the bundle comes with (deploy/bundle/bundled.mjs, deploy/release/scan.sh).

const root = fileURLToPath(new URL("../../../", import.meta.url))
let out = ""
beforeAll(async () => {
  out = await mkdtemp(join(tmpdir(), "bundled-"))
})
afterAll(() => rm(out, { recursive: true, force: true }))

/** Every package that `bundle` says it holds: its name, and the versions of it. */
const packagesOf = async (bundle: string) => {
  const folder = join(out, "bundled", bundle)
  const found = new Map<string, string[]>()
  for (const file of await readdir(folder, { recursive: true })) {
    if (!file.endsWith("package.json")) continue
    const { name, version } = JSON.parse(await readFile(join(folder, file), "utf8"))
    expect(file).toBe(`${name}@${version}/package.json`)
    found.set(name, [...(found.get(name) ?? []), version])
  }
  return found
}
const versionIn = async (folder: string, name: string) =>
  JSON.parse(await readFile(join(root, folder, "node_modules", name, "package.json"), "utf8")).version

it("comes with the name and version of each package in a program", async () => {
  const build = join(root, "deploy/bundle/build.mjs")
  await promisify(execFile)("node", ["--import", "tsx", build, "installer", out], { cwd: join(root, "apps/installer") })
  const packages = await packagesOf("installer")
  expect(packages.get("effect")).toEqual([await versionIn("apps/installer", "effect")])
  expect(packages.has("@modelcontextprotocol/client")).toBe(true) // of a package that the installer uses, not its own
  expect([...packages.keys()].filter((name) => name.startsWith("@agent-platform/"))).toEqual([])
})

it("and in the console's site", async () => {
  await promisify(execFile)("node", [join(root, "deploy/bundle/console.mjs"), out], { cwd: root })
  expect((await packagesOf("console")).get("effect")).toEqual([await versionIn("apps/console", "effect")])
  expect(await readdir(join(out, "site"))).toContain("index.html")
})
