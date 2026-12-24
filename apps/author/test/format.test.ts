// The formats the kit tells, against files the platform takes.
import { fits } from "@agent-platform/arc-mcp/testing/local"
import { packsRoot } from "@agent-platform/control-api"
import { testPacksRoot } from "@agent-platform/testing"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { formatOf, type Part, PARTS } from "../src/format"

const schemaOf = (part: Part) => JSON.parse(formatOf(part).replace(/^.*\n\n/, "")) as Record<string, unknown>
const starter = new URL("../starter", import.meta.url).pathname

const partOf = (path: string): Part | undefined =>
  path === "pack.json"
    ? "pack"
    : path.endsWith(".spec.json")
    ? "agent"
    : path.endsWith(".job.json")
    ? "job"
    : path.startsWith("integrations/") && !path.endsWith(".openapi.json")
    ? "api"
    : undefined

describe("the formats", () => {
  it("offer no null, no number JSON cannot write and no field the platform would refuse", () => {
    for (const part of PARTS) expect(formatOf(part)).not.toMatch(/"null"|Infinity|NaN|"additionalProperties": true/)
    for (const part of ["pack", "agent", "job", "api"] as const) {
      expect(schemaOf(part)).toMatchObject({ type: "object", additionalProperties: false })
    }
    const job = schemaOf("job").properties as object
    expect(job).not.toHaveProperty("tenant")
    expect(job).not.toHaveProperty("team")
    expect(schemaOf("api").properties).not.toHaveProperty("document")
  })

  it("fit every file of every pack there is, and refuse a field that is not known", async () => {
    let read = 0
    for (const folder of [starter, ...await folders(packsRoot), ...await folders(testPacksRoot)]) {
      for (const path of await readdir(folder, { recursive: true })) {
        const part = partOf(path)
        if (part === undefined) continue
        const schema = schemaOf(part)
        const content = JSON.parse(await readFile(join(folder, path), "utf8"))
        expect(await fits(schema, content), `${folder}/${path}`).toBe(true)
        expect(await fits(schema, { ...content, surprise: 1 }), `${folder}/${path}`).toBe(false)
        read++
      }
    }
    expect(read).toBeGreaterThan(20)
  })
})

const folders = async (root: string) =>
  (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(root, e.name))
