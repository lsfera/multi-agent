// The command as it is run. What `prepare` makes is in prepare.test.ts; that a namespace is made and deleted for real is
// tried by the installation's tests (deploy/hosts/move-test.mjs).
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"

const main = new URL("../src/main.ts", import.meta.url).pathname
let folder = ""
const command = (...args: string[]) =>
  new Promise<{ code: number; said: string }>((resolve) =>
    execFile(
      process.execPath,
      ["--import", "tsx", main, ...args],
      (e, out, said) => resolve({ code: e === null ? 0 : Number(e.code), said: said || out })
    )
  )

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "operator-"))
  await mkdir(join(folder, "platform"))
  await writeFile(join(folder, "platform/scopes.json"), JSON.stringify({ tenants: { acme: {} } }))
})
afterEach(() => rm(folder, { recursive: true, force: true }))

it("does not delete the runs of a tenant that is still there", async () => {
  const refused = await command("forget", folder, "acme")
  expect(refused).toMatchObject({ code: 1, said: expect.stringContaining("platform/scopes.json names acme") })
})

it("says which pool of worker machines each tenant is in", async () => {
  const scopes = (tenants: unknown) => writeFile(join(folder, "platform/scopes.json"), JSON.stringify({ tenants }))
  await scopes({ acme: {}, globex: { teams: [], pool: "apart" }, initech: { pool: "shared" } })
  expect(await command("pools", folder)).toEqual({ code: 0, said: "shared acme\napart globex\nshared initech\n" })
  await scopes({ acme: { pool: "a b" } })
  expect(await command("pools", folder)).toMatchObject({ code: 1, said: expect.stringContaining("the pool of acme") })
})

it("says how it is used when it is used otherwise", async () => {
  const wrong = [[], ["forget", folder], ["prepare", folder, "acme"], ["fly", folder]]
  for (const { code, said } of await Promise.all(wrong.map((args) => command(...args)))) {
    expect(code).toBe(1)
    expect(said).toContain("forget <folder> <tenant>")
  }
})
