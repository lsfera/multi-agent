// The formats the kit tells, against files the platform takes, and what a version of them promises
// (docs/author-formats.md).
import { fits } from "@agent-platform/arc-mcp/testing/local"
import { packsRoot } from "@agent-platform/control-api"
import { PACK_FORMAT, packFromFolder } from "@agent-platform/control-api/authoring"
import { testPacksRoot } from "@agent-platform/testing"
import { Effect } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { basename, join } from "node:path"
import { describe, expect, it } from "vitest"
import { formatOf, JSON_PARTS, type JsonPart, PARTS, schemaOf } from "../src/format"

const contracts = new URL("../../../contracts", import.meta.url).pathname
/** Those of the console's browser tests, which only CI runs on every change. */
const browserPacks = new URL("../../console/e2e/packs", import.meta.url).pathname
/** Packs written in this version and never changed since. */
const frozen = join(contracts, "conformance", `pack.${PACK_FORMAT}`)
const starter = new URL("../starter", import.meta.url).pathname

const partOf = (path: string): JsonPart | undefined =>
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
    for (const part of JSON_PARTS) {
      expect(schemaOf(part)).toMatchObject({ type: "object", additionalProperties: false })
      const told = formatOf(part)
      expect(JSON.parse(told.slice(told.indexOf("\n\n")))).toEqual(schemaOf(part))
    }
    for (const part of PARTS) expect(formatOf(part)).toContain(`${PACK_FORMAT}, a beta`)
    const job = schemaOf("job").properties as object
    expect(job).not.toHaveProperty("tenant")
    expect(job).not.toHaveProperty("team")
    expect(schemaOf("api").properties).not.toHaveProperty("document")
  })

  it("fit every file of every pack there is, and refuse a field that is not known", async () => {
    let read = 0
    for (
      const folder of [
        starter,
        ...await folders(packsRoot),
        ...await folders(testPacksRoot),
        ...await folders(browserPacks),
        ...await folders(frozen)
      ]
    ) {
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

describe(`the version ${PACK_FORMAT}`, () => {
  // A difference here is a change of the format. If it only adds what may be left out, write the files again
  // (`pnpm --filter @agent-platform/author test -u`); if not, it belongs in a new version.
  it("is published as the platform reads it", async () => {
    for (const part of JSON_PARTS) {
      await expect(`${JSON.stringify(schemaOf(part), null, 2)}\n`)
        .toMatchFileSnapshot(join(contracts, "schema", `${part}.${PACK_FORMAT}.schema.json`))
    }
  })

  // Never change such a pack, nor its hash: one that no longer reads, or reads as something else, is one an author or a
  // tenant already has. For a field that is added, put a pack beside it.
  it("still reads every pack it has read, as the same pack", async () => {
    const hashes: Record<string, string> = {}
    for (const folder of await folders(frozen)) {
      const id = basename(folder)
      hashes[id] = (await Effect.runPromise(packFromFolder(frozen, id))).hash
    }
    expect(hashes).toEqual({
      everything: "sha256:e3dd0218e3616e363ef11746dd450acddb790ad786aa7654cc5fede9be70a8cb",
      limited: "sha256:421d7ed7f745ef9e33c46746e8b95ec47e9a0b13774aca6ccb3e72d601c2cc0d"
    })
  })

  it("has a pack that uses each of its fields", async () => {
    const contents: Record<JsonPart, unknown[]> = { pack: [], agent: [], job: [], api: [] }
    for (const folder of await folders(frozen)) {
      for (const path of await readdir(folder, { recursive: true })) {
        const part = partOf(path)
        if (part) contents[part].push(JSON.parse(await readFile(join(folder, path), "utf8")))
      }
    }
    for (const part of JSON_PARTS) {
      const fields = fieldsOf(schemaOf(part))
      expect(fields.size).toBeGreaterThan(10)
      const used = new Set(contents[part].flatMap((c) => usedOf(c, fields)))
      expect([...fields].filter((f) => !used.has(f)), part).toEqual([])
    }
  })
})

/** Where a value of any name goes, as in the answer's fields: `output.*.type`. */
const ANY = "*"

/** Every field a schema names, by its path. */
const fieldsOf = (root: Record<string, unknown>): ReadonlySet<string> => {
  const found = new Set<string>()
  const walk = (schema: unknown, at: string): void => {
    if (schema === null || typeof schema !== "object") return
    if ("$ref" in schema) throw new Error(`${at} refers to a definition: follow it here`)
    const { additionalProperties, anyOf, items, properties } = schema as Record<string, unknown>
    for (const [name, field] of Object.entries(properties ?? {})) {
      found.add(`${at}.${name}`)
      walk(field, `${at}.${name}`)
    }
    walk(items, at)
    walk(additionalProperties, `${at}.${ANY}`)
    for (const one of (anyOf ?? []) as unknown[]) walk(one, at)
  }
  walk(root, "")
  return found
}

/** Those of the fields a file gives. */
const usedOf = (content: unknown, fields: ReadonlySet<string>, at = ""): string[] =>
  Array.isArray(content)
    ? content.flatMap((x) => usedOf(x, fields, at))
    : content !== null && typeof content === "object"
    ? Object.entries(content).flatMap(([name, value]) => {
      const path = `${at}.${fields.has(`${at}.${name}`) ? name : ANY}`
      return [path, ...usedOf(value, fields, path)]
    })
    : []

const folders = async (root: string) =>
  (await readdir(root, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => join(root, e.name))
