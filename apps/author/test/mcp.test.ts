// The kit as an AI assistant meets it: started by the command in .mcp.json, spoken to over its input and output.
import { connectLocal } from "@agent-platform/arc-mcp/testing/local"
import { spawn } from "node:child_process"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { temporary } from "./support"

const root = new URL("../../..", import.meta.url).pathname
const { mcpServers } = JSON.parse(await readFile(join(root, ".mcp.json"), "utf8"))
const { args, command } = mcpServers["agent-author"] as { command: string; args: string[] }

let kit: Awaited<ReturnType<typeof connectLocal>>
beforeAll(async () => {
  kit = await connectLocal({ command, args, cwd: root })
}, 60_000)
afterAll(() => kit?.close())
const call = async (name: string, given: Record<string, unknown> = {}) => {
  const r = await kit.callTool({ name, arguments: given })
  return { failed: r.isError === true, text: (r.content as { text: string }[])[0]!.text }
}

describe("the MCP server", () => {
  it("says what it is for, and which tools change files", async () => {
    expect(kit.getInstructions()).toContain("how_to_write_an_agent")
    const { tools } = await kit.listTools()
    expect(tools.map((t) => [t.name, t.annotations?.readOnlyHint])).toEqual([
      ["how_to_write_an_agent", true],
      ["new_pack", false],
      ["check_pack", true],
      ["read_api", true],
      ["add_api", false],
      ["format", true],
      ["zip_pack", false]
    ])
    for (const t of tools) expect(JSON.stringify(t.inputSchema)).not.toMatch(/"null"|\$ref/)
  })

  it("takes an author from nothing to a file to upload", async () => {
    const dir = await temporary()
    const folder = join(dir, "desk")
    expect((await call("how_to_write_an_agent")).text).toMatch(/^# Write an agent/)
    expect(await call("new_pack", { folder })).toMatchObject({ failed: false })
    const document = join(folder, "integrations/desk.openapi.json")
    expect((await call("read_api", { document })).text).toContain("- publicHolidays: GET")
    expect(await call("add_api", { folder, id: "more", document, operations: ["publicHolidays"] })).toMatchObject({
      failed: false
    })
    expect((await call("check_pack", { folder })).text).toContain("no agent uses more.publicHolidays")
    expect((await call("format", { part: "job" })).text).toContain("jobs/<id>.job.json")
    expect(await call("zip_pack", { folder })).toMatchObject({ failed: false })
    expect((await readdir(dir)).sort()).toEqual(["desk", "desk.zip"])
  })

  it("answers a mistake with what is wrong, for the assistant to put right", async () => {
    const dir = await temporary()
    expect(await call("check_pack", { folder: dir })).toEqual({
      failed: true,
      text: `${dir} holds no pack.json: name the folder of a pack, or start one`
    })
    expect(await call("format", { part: "nothing" })).toMatchObject({ failed: true })
    expect(await call("check_pack", { folder: dir, surprise: 1 })).toMatchObject({ failed: true })
  })
})

const run = (given: readonly string[], cwd = root) =>
  new Promise<{ code: number | null; out: string; err: string }>((done) => {
    const p = spawn("pnpm", ["--silent", "author", ...given], { cwd, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    let err = ""
    p.stdout.on("data", (d) => out += d)
    p.stderr.on("data", (d) => err += d)
    p.on("close", (code) => done({ code, out, err }))
  })

describe("the command", () => {
  it("does what is asked, whole, and ends well", async () => {
    const { code, err, out } = await run(["format", "agent"])
    expect({ code, err }).toEqual({ code: 0, err: "" })
    expect(() => JSON.parse(out.slice(out.indexOf("\n\n")))).not.toThrow()
  }, 60_000)
  it("ends with 1 and says why on the other output", async () => {
    for (
      const [given, why] of [
        [["check", "/nowhere"], "/nowhere holds no pack.json"],
        [["check"], `"check" takes one name, not 0`],
        [["frobnicate"], `there is no "frobnicate"`],
        [[], "author, to write an agent"],
        [["check", "x", "--loud"], "--loud"]
      ] as const
    ) {
      const { code, err, out } = await run(given)
      expect({ code, out }, given.join(" ")).toEqual({ code: 1, out: "" })
      expect(err).toContain(why)
    }
  }, 60_000)
  it("takes a path from where it is typed", async () => {
    const { code, out } = await run(["check", "revenue"], join(root, "packs"))
    expect(code).toBe(0)
    expect(out).toContain("revenue")
  }, 60_000)
})
