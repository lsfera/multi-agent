import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { afterAll, beforeAll, expect, it } from "vitest"

// What people read of a release: its page (deploy/release/page.sh) and each package's description both come from
// deploy/release/packages.md, so that has to know all that deploy/release/push.sh puts into one.

const release = fileURLToPath(new URL("../../../deploy/release/", import.meta.url))
const FROM = "registry.example.com/platform"
let folder = ""
let push = ""
let own: string[] = []
beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "release-page-"))
  push = await readFile(join(release, "push.sh"), "utf8")
  own = /^parts=\((.+)\)$/m.exec(push)![1]!.split(" ")
})
afterAll(() => rm(folder, { recursive: true, force: true }))

const pageOf = async (parts: readonly string[], last = "") => {
  const stock = /^stock="([^"]+)"$/m.exec(push)![1]!
  const named = parts.map((p) => `${p.toUpperCase()}_IMAGE=${FROM}/${p}@sha256:0`)
  await writeFile(
    join(folder, "release.env"),
    ["RELEASE=2026-01-02-abcdef0", "DATABASE_VERSION=28", ...named, stock, ""].join("\n")
  )
  const env = { ...process.env, SOURCE: "https://example.com/repository" }
  return (await promisify(execFile)(join(release, "page.sh"), [folder, FROM, last], { env })).stdout
}

it("explains every package and image of a release, and how to install it", async () => {
  const page = await pageOf(own)
  for (const p of ["release", ...own]) expect(page).toContain(`\n| \`${p}\` | `)
  expect(page).toContain(`docker run --rm ${FROM}/release:2026-01-02-abcdef0 | tar -x`)
  expect(page).toContain("https://example.com/repository/blob/2026-01-02-abcdef0/docs/hosts.md")
  expect(page).toContain("version 28")
})

it("says when only the systems under the images are newer", async () => {
  const again = "The same platform as 2026-01-01-abcdef0, built again"
  expect(await pageOf(own, "2026-01-01-abcdef0")).toContain(again)
  expect(await pageOf(own, "2026-01-01-0fedcba")).not.toContain("built again")
  expect(await pageOf(own)).not.toContain("built again")
})

it("is not written while a package is not explained", async () => {
  await expect(pageOf([...own, "novelty"])).rejects.toThrow("packages.md does not say what novelty is")
})

it("has a description for each package that GitHub shows whole", async () => {
  const about = /^about\(\) \{.+?^\}$/ms.exec(push)![0]
  for (const p of ["release", ...own]) {
    const { stdout } = await promisify(execFile)("bash", ["-c", `${about}\nabout "$1"`, "push.sh", p], {
      cwd: join(release, "../..")
    })
    expect(stdout.trim()).toMatch(/^[A-Z][^`|]+\.$/)
    expect(stdout.trim().length).toBeLessThanOrEqual(512) // GitHub's limit
  }
})
