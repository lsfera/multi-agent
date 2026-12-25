import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { newKey, readTenantFile, writeTenantFile } from "../src/edge/move/file"

// A tenant's data on its way to another installation: only the one it was written for reads it, whole or not at all.

let folder: string
beforeAll(async () => void (folder = await mkdtemp(join(tmpdir(), "tenant-file-"))))
afterAll(() => rm(folder, { recursive: true, force: true }))

const read = async (path: string, identity: string) => {
  const lines: string[] = []
  for await (const line of readTenantFile(path, identity)) lines.push(line)
  return lines
}
const written = async (name: string, lines: readonly string[]) => {
  const key = await newKey()
  const path = join(folder, name)
  await writeTenantFile(path, key.recipient, async (write) => {
    for (const line of lines) await write(line)
  })
  return { path, ...key }
}

describe("a tenant's file", () => {
  it("gives back the lines, whatever is in them, and is for one reader", async () => {
    // Characters that other readers take for the end of a line, a line of megabytes, and one that ends within a chunk.
    const lines = [
      "{\"a\":\"\u2028\u2029\u0085\r\"}",
      "è漢😀".repeat(400_000),
      "",
      ...Array.from({ length: 5000 }, (_, i) => `row ${i}`)
    ]
    const { identity, path } = await written("one.age", lines)
    expect(await read(path, identity)).toEqual(lines)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await readFile(path)).includes("row 1")).toBe(false)
    await expect(read(path, (await newKey()).identity)).rejects.toThrow()
  })

  it("that was cut or changed is not read to its end", async () => {
    const { identity, path } = await written("two.age", Array.from({ length: 60_000 }, () => crypto.randomUUID()))
    const whole = await readFile(path)
    const changed = Buffer.from(whole)
    changed[whole.length - 500]! ^= 1
    for (const broken of [whole.subarray(0, whole.length - 70_000), whole.subarray(0, 40), changed, Buffer.alloc(0)]) {
      await writeFile(path, broken)
      await expect(read(path, identity)).rejects.toThrow()
    }
  })

  it("has its name only once it is whole", async () => {
    const { recipient } = await newKey()
    const path = join(folder, "three.age")
    await expect(writeTenantFile(path, recipient, async (write) => {
      await write("a line")
      throw new Error("the database went away")
    })).rejects.toThrow("the database went away")
    expect(await readdir(folder)).not.toContain("three.age")
    await expect(writeTenantFile(join(folder, "none/four.age"), recipient, async (write) => {
      for (let i = 0; i < 200_000; i++) await write(crypto.randomUUID())
    })).rejects.toThrow("ENOENT")
    await expect(writeTenantFile(path, recipient, (write) => write("two\nlines"))).rejects.toThrow("a line break")
  })
})
