// The kit against the platform's own reading of a pack: what it starts, what it says, and what it refuses.
import { loadPackCatalog, packsRoot } from "@agent-platform/control-api"
import { testPacksRoot } from "@agent-platform/testing"
import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import { readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { checkPack, newPack, zipPack } from "../src/pack"
import { readGuide } from "../src/tools"
import { change, guideExample, ok, refusal, temporary, write } from "./support"

describe("starting a pack", () => {
  it("writes one that is sound, under the name of its folder", async () => {
    const folder = join(await temporary(), "night-desk")
    expect(await ok(newPack(folder))).toContain("night-desk 0.1.0 is sound")
    const files = (await readdir(folder, { recursive: true, withFileTypes: true })).filter((e) => e.isFile())
    expect(files.map((e) => e.name).sort()).toEqual([
      "night-desk.job.json",
      "night-desk.json",
      "night-desk.openapi.json",
      "night-desk.spec.json",
      "pack.json"
    ])
    for (const f of files) expect(await readFile(join(f.parentPath, f.name), "utf8")).not.toMatch(/holiday.desk/i)
  })

  it("never writes over what is there, and refuses a name that cannot be an id", async () => {
    const dir = await temporary()
    const folder = join(dir, "mine")
    await write(folder, { "notes.txt": "keep me" })
    expect(await refusal(newPack(folder))).toContain("is not empty")
    expect(await readdir(folder)).toEqual(["notes.txt"])
    await writeFile(join(dir, "file"), "")
    expect(await refusal(newPack(join(dir, "file")))).toContain("is not empty")
    expect(await refusal(newPack(join(dir, "My Desk")))).toContain("cannot be a pack's id")
  })
})

describe("checking a pack", () => {
  it("accepts what the platform accepts: the one that ships and the test packs", async () => {
    for (const root of [packsRoot, testPacksRoot]) {
      const packs = (await Effect.runPromise(loadPackCatalog(root))).list()
      expect(packs.length).toBeGreaterThan(0)
      for (const p of packs) expect(await ok(checkPack(join(root, p.id)))).toContain(`${p.id} ${p.version} is sound`)
    }
  })

  it("says every problem at once, and none of them when they are put right", async () => {
    const folder = join(await temporary(), "desk")
    await ok(newPack(folder))
    await change(join(folder, "agents/desk.spec.json"), (a) => ({ ...a, riskTier: "trusted", surprise: 1 }))
    await change(join(folder, "jobs/desk.job.json"), (j) => ({ ...j, tenant: "acme" }))
    await write(folder, { "notes.md": "a note" })
    const said = await refusal(checkPack(folder))
    expect(said).toContain("desk is not sound yet. 3 problems:")
    expect(said).toMatch(/- notes\.md is not part of a pack/)
    expect(said).toMatch(/- agents\/desk\.spec\.json: /)
    expect(said).toMatch(/- jobs\/desk\.job\.json: a job of a pack names no tenant or team/)
  })

  it("does not read through a folder that is no pack", async () => {
    const dir = await temporary()
    await write(dir, { "secret/deep.txt": "x" })
    expect(await refusal(checkPack(dir))).toContain("holds no pack.json")
    expect(await refusal(checkPack(join(dir, "nowhere")))).toContain("holds no pack.json")
  })

  it("does not mind what macOS leaves in a folder that was looked at", async () => {
    const folder = join(await temporary(), "desk")
    await ok(newPack(folder))
    await write(folder, { ".DS_Store": "\u0000", "agents/.DS_Store": "\u0000" })
    expect(await ok(checkPack(folder))).toContain("is sound")
  })

  it("says what an agent reads, what it changes and who approves, and what the tenant must have", async () => {
    const audit = await ok(checkPack(join(testPacksRoot, "parcel-audit")))
    expect(audit).toMatch(/uses {5}\S+ \(of the catalog server fake-kb, which the tenant must have\)/)
    expect(audit).toMatch(/uses {5}\S+ \(of the data source shop, which the tenant must have\)/)
    const desk = await ok(checkPack(join(testPacksRoot, "parcel-desk")))
    expect(desk).toMatch(/changes {2}parcels\.\S+ \(\w+\): a person approves each call, and sees \w+ as the amount/)
    expect(desk).toMatch(/leads {4}parcel-/)
    expect(desk).toMatch(/Secrets it names[^\n]*\n {2}api-parcels, the key of parcels/)
  })
})

describe("the guide", () => {
  it("has an example that is sound, whole, and needs no second look", async () => {
    const files = guideExample(await ok(readGuide))
    expect(Object.keys(files).sort()).toEqual([
      "agents/stock-desk.spec.json",
      "integrations/stock.json",
      "integrations/stock.openapi.json",
      "jobs/morning-stock.job.json",
      "pack.json",
      "skills/reorder-rules/SKILL.md"
    ])
    const folder = join(await temporary(), "stock-desk")
    await write(folder, files)
    const said = await ok(checkPack(folder))
    expect(said).toContain(
      "changes  stock.orderItem (internal): a person approves each call, and sees total as the amount"
    )
    expect(said).toContain("stock-desk, started by hand, on a schedule (30 7 * * 1-5)")
    expect(said).not.toContain("second look")
  })

  it("is what Claude Code reads as a skill: a name, and when to use it", async () => {
    const path = new URL("../../../.claude/skills/write-agent/SKILL.md", import.meta.url)
    expect(await readFile(path, "utf8")).toMatch(/^---\nname: write-agent\ndescription: .{40,1024}\n---\n/)
    expect(await ok(readGuide)).toMatch(/^# Write an agent\n/)
  })
})

describe("a second look", () => {
  const stock = async () => {
    const folder = join(await temporary(), "stock-desk")
    await write(folder, guideExample(await ok(readGuide)))
    return folder
  }
  it("points at money nobody is told of, a tool nobody uses and a run with no end to its cost", async () => {
    const folder = await stock()
    await change(join(folder, "integrations/stock.json"), (i) => ({
      ...i,
      operations: i.operations.map(({ amountParam: _, ...o }: Record<string, unknown>) => o)
    }))
    await change(join(folder, "agents/stock-desk.spec.json"), ({ limits: { maxTotalTokens: _, ...limits }, ...a }) => ({
      ...a,
      limits,
      tools: ["stock.orderItem"]
    }))
    const said = await ok(checkPack(folder))
    expect(said).toContain(
      `stock.orderItem changes something and takes total: if that is money, say so with "amountParam"`
    )
    expect(said).toContain("no agent uses stock.listItems")
    expect(said).toContain("stock-desk has no maxTotalTokens")
  })
  it("points at an address of one's own machine, a description still to write and a job with no test", async () => {
    const folder = await stock()
    // One the tenant may leave as it is does not help: it would be left at this address.
    await change(join(folder, "pack.json"), (p) => ({
      ...p,
      settings: [{ id: "address", label: "Address", kind: "address", integration: "stock" }]
    }))
    await change(join(folder, "integrations/stock.json"), (i) => ({
      ...i,
      baseUrl: "http://localhost:8080",
      operations: i.operations.map((o: object, n: number) => n === 0 ? { ...o, description: "TODO: say it" } : o)
    }))
    await change(join(folder, "jobs/morning-stock.job.json"), (j) => ({ ...j, input: { shelf: "A" } }))
    const said = await ok(checkPack(folder))
    expect(said).toContain("stock is at http://localhost:8080: give the pack a required setting")
    expect(said).toContain("stock.listItems still says TODO")
    expect(said).toContain(`job morning-stock has no "test"`)
  })
})

describe("the file to upload", () => {
  it("is the same pack to the platform as its folder", async () => {
    const { packFromFolder, packFromZip } = await import("@agent-platform/control-api/authoring")
    const dir = await temporary()
    const folder = join(dir, "desk")
    await ok(newPack(folder))
    await write(folder, { ".DS_Store": "\u0000" })
    expect(await ok(zipPack(folder))).toContain(`Wrote ${folder}.zip`)
    const [zipped, read] = await Promise.all([
      Effect.runPromise(packFromZip(await readFile(`${folder}.zip`))),
      Effect.runPromise(packFromFolder(dir, "desk"))
    ])
    expect(zipped.hash).toBe(read.hash)
    expect((await readFile(`${folder}.zip`)).includes(".DS_Store")).toBe(false)
  })
  it("is not written for a pack that is not sound, or one the console would not take", async () => {
    const dir = await temporary()
    const folder = join(dir, "desk")
    await ok(newPack(folder))
    const [api, document] = await Promise.all(
      ["desk.json", "desk.openapi.json"].map(async (n) =>
        JSON.parse(await readFile(join(folder, "integrations", n), "utf8"))
      )
    )
    // Text that no zip makes much smaller, in files that are each within their own limit.
    for (const id of ["one", "two"]) {
      const description = randomBytes(700_000).toString("base64")
      await write(folder, {
        [`integrations/${id}.json`]: JSON.stringify({ ...api, id }),
        [`integrations/${id}.openapi.json`]: JSON.stringify({ ...document, info: { ...document.info, description } })
      })
    }
    expect(await refusal(zipPack(folder))).toMatch(/desk is \d{4} KB as a file, and the console takes 1024/)
    await change(join(folder, "pack.json"), (p) => ({ ...p, id: "other" }))
    expect(await refusal(zipPack(folder))).toContain("is not sound yet")
    await writeFile(join(dir, "notes.txt"), "keep me")
    expect(await refusal(zipPack(folder, join(dir, "notes.txt")))).toContain("does not end in .zip")
    expect(await readFile(join(dir, "notes.txt"), "utf8")).toBe("keep me")
    expect((await readdir(dir)).sort()).toEqual(["desk", "notes.txt"])
  })
})
