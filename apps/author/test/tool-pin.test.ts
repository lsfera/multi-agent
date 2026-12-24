// From an image in a registry to an entry of the catalog, on a real registry and this machine's Docker; and the tools
// this repository has of its own.
import { loadInstalledEntry } from "@agent-platform/arc-mcp"
import { startRegistry } from "@agent-platform/testing"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { newTool } from "../src/tool"
import { readTool } from "../src/tool-folder"
import { pinTool } from "../src/tool-pin"
import { change, ok, refusal, temporary, write } from "./support"

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim()
const text = (...path: string[]) => readFile(join(...path), "utf8")

describe("pinning a tool", { timeout: 110_000 }, () => {
  const id = `pinned-${randomBytes(3).toString("hex")}`
  let registry: Awaited<ReturnType<typeof startRegistry>>
  let folder = ""
  let image = ""
  /** Builds the folder as it is now, and gives what the registry has it by. */
  const pushed = async () => {
    await docker("build", "-q", "-t", `${id}:test`, folder)
    return registry.push(`${id}:test`, id)
  }
  const pin = async (over: { image?: string; catalog?: string } = {}) => {
    const catalog = over.catalog ?? await temporary()
    return { catalog, effect: pinTool(folder, over.image ?? image, { catalog, say: () => Effect.void }) }
  }

  beforeAll(async () => {
    folder = join(await temporary(), id)
    await ok(newTool(folder))
    registry = await startRegistry()
    image = await pushed()
  }, 110_000)
  afterAll(async () => {
    await registry.stop()
    await docker("rmi", "-f", `${id}:test`)
  })

  it("wants an image by its digest, one that is there, and an entry that is finished", async () => {
    const unfinished = await pin()
    expect(await refusal(unfinished.effect)).toContain("entry.json still says TODO for license")
    await change(join(folder, "entry.json"), (e) => ({ ...e, publisher: "Test", license: "MIT" }))
    const byTag = await pin({ image: image.replace(/@.*/, ":1.0.0") })
    expect(await refusal(byTag.effect)).toContain("name the image by its digest")
    const missing = await pin({ image: image.replace(/@.*/, `@sha256:${"0".repeat(64)}`) })
    expect(await refusal(missing.effect)).toContain("cannot fetch")
    for (const { catalog } of [unfinished, byTag, missing]) expect(await readdir(catalog)).toEqual([])
  })

  it("tries that image, and writes an entry the platform reads", async () => {
    const { catalog, effect } = await pin()
    const said = await ok(effect)
    expect(said).toContain(`${id} 1.0.0 passes: the platform can run it and call it.`)
    expect(said).toContain("a new entry of the catalog")
    const loaded = await Effect.runPromise(loadInstalledEntry(catalog, id))
    expect(loaded.entry).toMatchObject({ image, license: "MIT", network: "closed", auth: "oidc" })
    expect(loaded.manifest).toEqual(JSON.parse(await text(folder, "manifest.json")))

    // Another image is another version, for whoever was granted this one.
    await write(folder, { "tool.py": `${await text(folder, "tool.py")}\n# changed\n` })
    const other = await pushed()
    expect(other).not.toBe(image)
    expect(await refusal((await pin({ catalog, image: other })).effect)).toContain(
      `${id} 1.0.0 is in the catalog with another image: give the tool another version`
    )
    await change(join(folder, "entry.json"), (e) => ({ ...e, version: "1.1.0" }))
    await change(join(folder, "manifest.json"), (m) => ({ ...m, server: { ...m.server, version: "1.1.0" } }))
    // The files say 1.1.0, and this image was built before they did.
    expect(await refusal((await pin({ catalog, image: other })).effect)).toContain(
      "the server is not what manifest.json"
    )
    expect(await ok((await pin({ catalog, image: await pushed() })).effect)).toContain("in place of version 1.0.0")
    expect((await Effect.runPromise(loadInstalledEntry(catalog, id))).entry.version).toBe("1.1.0")

    // An entry with files of its own is somebody else's.
    await write(join(catalog, id), { "seed.sql": "" })
    expect(await refusal((await pin({ catalog })).effect)).toContain("also holds seed.sql")
  })
})

describe("the tools of this repository", async () => {
  const root = new URL("../../../tools", import.meta.url).pathname
  const folders = (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) =>
    join(root, d.name)
  )

  it.each(folders.map((folder) => [basename(folder), folder]))(
    "%s is complete, with a door like the starter's",
    async (_, folder) => {
      const { entry } = await ok(readTool(folder))
      expect(JSON.stringify(entry)).not.toContain("TODO")
      // Each tool has a copy, so a change to the starter's has to reach them all.
      if ((await readdir(folder)).includes("server.py")) {
        expect(await text(folder, "server.py")).toBe(
          await text(new URL("../tool-starter/server.py", import.meta.url).pathname)
        )
      }
    }
  )
})
