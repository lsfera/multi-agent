import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { describe, expect, it } from "vitest"

// What the content image holds (deploy/images/content.mjs): everything, or nothing of a tenant it was not made for.

const root = fileURLToPath(new URL("../../..", import.meta.url))
const run = promisify(execFile)

/** Puts the content of a repository together, and says what is in it. */
const assemble = async (from: string, ...tenants: string[]) => {
  const to = await mkdtemp(join(tmpdir(), "content-"))
  await run(process.execPath, [join(root, "deploy/images/content.mjs"), from, to, ...tenants])
  const files = (await readdir(to, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
  return {
    files: files.map((f) => join(f.parentPath, f.name).slice(to.length + 1)).sort(),
    folders: (await readdir(to)).sort(),
    text: (await Promise.all(files.map((f) => readFile(join(f.parentPath, f.name), "utf8")))).join("\n"),
    tenants: Object.keys(JSON.parse(await readFile(join(to, "config/scopes.json"), "utf8")).tenants)
  }
}

const repository = async (more: Record<string, string> = {}) => {
  const from = await mkdtemp(join(tmpdir(), "repository-"))
  const files = {
    "config/scopes.json": JSON.stringify({
      levels: ["organization", "tenant"],
      organization: {},
      tenants: {
        northwind: { teams: [], secrets: ["key-northwind"], databases: ["orders"], skills: ["tone"] },
        contoso: { teams: [], secrets: ["key-contoso"], databases: ["claims"], peers: ["contoso-buyer"] },
        fabrikam: { teams: [], secrets: [] }
      }
    }),
    "agents/specs/helper.spec.json": "{}",
    "skills/tone/SKILL.md": "tone",
    "skills/claims-rules/SKILL.md": "rules",
    "db-catalog/orders/source.json": "{}",
    "db-catalog/claims/source.json": "{}",
    "peer-catalog/contoso-buyer/peer.json": "{}",
    "mcp-catalog/deepwiki/entry.json": "{}",
    "packs/revenue/pack.json": "{}",
    "tenants/README.md": "",
    "tenants/northwind/agents/a.spec.json": "{}",
    "tenants/contoso/jobs/contoso-claims.job.json": "{}",
    ...more
  }
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(from, path)), { recursive: true })
    await writeFile(join(from, path), text)
  }
  return from
}

describe("the content image", () => {
  it("made for one tenant has what is everyone's and what is that tenant's, and does not name another", async () => {
    const made = await assemble(await repository(), "northwind")
    expect(made.files).toEqual([
      "agents/specs/helper.spec.json",
      "config/scopes.json",
      "db-catalog/orders/source.json",
      "mcp-catalog/deepwiki/entry.json",
      "packs/revenue/pack.json",
      "skills/tone/SKILL.md",
      "tenants/northwind/agents/a.spec.json"
    ])
    expect(made.tenants).toEqual(["northwind"])
    expect(`${made.files.join("\n")}\n${made.text}`).not.toMatch(/contoso|fabrikam/)
  })

  it("made for all has every tenant's", async () => {
    const made = await assemble(await repository())
    expect(made.tenants).toEqual(["northwind", "contoso", "fabrikam"])
    expect(made.files).toEqual(expect.arrayContaining([
      "skills/claims-rules/SKILL.md",
      "peer-catalog/contoso-buyer/peer.json",
      "tenants/contoso/jobs/contoso-claims.job.json",
      "tenants/northwind/agents/a.spec.json"
    ]))
  })

  it("has every folder the API and the workers read, also for a tenant with nothing of its own", async () => {
    const made = await assemble(await repository(), "fabrikam")
    expect(made.folders).toEqual((await assemble(await repository())).folders)
  })

  it("is not made for a tenant there is not, nor with content that is no tenant's", async () => {
    await expect(assemble(await repository(), "nortwind")).rejects.toThrow(
      "not a tenant of config/scopes.json: nortwind"
    )
    await expect(assemble(await repository({ "tenants/nortwind/agents/b.spec.json": "{}" })))
      .rejects.toThrow("tenants/ has a folder for no tenant of config/scopes.json: nortwind")
  })

  it("can be made of this repository: globex gets nothing of the examples, which are acme's", async () => {
    const { files } = await assemble(root, "globex")
    expect(files.filter((f) => f.startsWith("tenants/") || f.startsWith("db-catalog/"))).toEqual([])
    expect((await assemble(root)).files).toContain("tenants/acme/jobs/holidays-italy.job.json")
  })
})
