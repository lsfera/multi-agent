import { Effect, Result } from "effect"
import { execFile } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { GUIDE, GUIDES, PICTURES, REPOSITORY } from "../src/contents"
import { entriesOf, hrefOf, linksOf, manualOf, type Sources } from "../src/pages"
import { filesOf } from "../src/view"

const root = new URL("../../../", import.meta.url).pathname
const guides: Sources = Object.fromEntries(
  [GUIDE, ...GUIDES].map((f) => [f, readFileSync(join(root, "docs", f), "utf8")])
)
const manual = Result.getOrThrow(manualOf(guides))
/** Why a changed guide makes no manual. */
const refused = (file: string, change: (text: string) => string) =>
  Result.match(manualOf({ ...guides, [file]: change(guides[file]!) }), {
    onFailure: (e) => e.message,
    onSuccess: () => "it does"
  })

describe("from the guides to the pages", () => {
  it("has a page for every section of the user guide, and for each other guide", () => {
    const sections = [...guides[GUIDE]!.matchAll(/^## (.+)$/gm)].map((m) => m[1])
    expect(manual.pages.filter((p) => p.file === GUIDE).map((p) => p.title).sort()).toEqual(sections.sort())
    expect(manual.pages.filter((p) => p.file !== GUIDE).map((p) => p.file)).toEqual([...GUIDES])
    expect(new Set(manual.pages.map((p) => p.slug)).size).toBe(manual.pages.length)
    // What each role is for is the guide's own words.
    expect(manual.roles.map((r) => r.role)).toEqual(["Approver", "Operator", "Tenant admin", "Manager"])
    expect(manual.roles[0]!.about).toBe("says yes or no to what agents want to change")
  })

  it("says what is in the way of a guide that changed", () => {
    expect(refused(GUIDE, (t) => t + "\n## Something new\n\nText.\n")).toContain(
      "contents.ts does not name \"Something new\""
    )
    expect(refused(GUIDE, (t) => t.replace("## Keys", "## Your keys"))).toContain("contents.ts names \"Keys\"")
    expect(refused(GUIDE, (t) => t.replace("| Approver |", "| Decider |"))).toContain(
      "what contents.ts says of Approver"
    )
    expect(refused(GUIDE, (t) => t.replace("# User manual", "Hello."))).toContain("does not begin with its title")
    expect(refused("write-tools.md", (t) => t + "\n<b>raw</b>\n")).toMatch(/docs\/write-tools\.md: .*line \d+/i)
    expect(refused("write-tools.md", (t) => t + "\n# Another title\n")).toContain("needs one title")
  })

  it("leads where the guides do: to chapters, places on a page, or the repository", () => {
    const to = (slug: string, url: string) => hrefOf(manual, manual.pages.find((p) => p.slug === slug), url)
    expect(to("approving", "#keys")).toBe("./keys")
    expect(to("approving", "write-tools.md")).toBe("./write-a-tool-of-your-own")
    expect(to("write-a-tool-of-your-own", "user-guide.md")).toBe("./")
    expect(to("write-a-tool-of-your-own", "user-guide.md#keys")).toBe("./keys")
    expect(to("write-a-tool-of-your-own", "#a-tool-in-this-repository")).toBe("#a-tool-in-this-repository")
    expect(to("write-a-tool-of-your-own", "hosts.md#tool-servers")).toBe(`${REPOSITORY}docs/hosts.md#tool-servers`)
    expect(to("write-a-tool-of-your-own", "../packs/README.md")).toBe(`${REPOSITORY}packs/README.md`)
    expect(to("approving", "images/run.png")).toBe("./images/run.png")
    expect(to("approving", "https://example.com/")).toBe("https://example.com/")
    expect(to("approving", "#no-such-section")).toBeUndefined()
    expect(to("approving", "write-tools.md#no-such-section")).toBeUndefined()
  })

  it("has every file of the repository that a guide leads to", () => {
    const outside = manual.pages.flatMap((p) =>
      linksOf(p.blocks).map((url) => hrefOf(manual, p, url) ?? `${p.slug}: ${url}`)
    )
      .filter((href) => href.startsWith(REPOSITORY))
    expect(outside.length).toBeGreaterThan(5)
    expect(outside.map((h) => h.slice(REPOSITORY.length).split("#")[0]!).filter((f) => !existsSync(join(root, f))))
      .toEqual([])
  })
})

describe("the site", () => {
  let out = ""
  beforeAll(async () => {
    out = await mkdtemp(join(tmpdir(), "manual-"))
    await writeFile(join(out, "of-the-one-before.html"), "")
    await promisify(execFile)("node", ["--import", "tsx", "src/main.ts", "build", out], {
      cwd: join(root, "apps/manual")
    })
  })
  afterAll(() => rm(out, { recursive: true, force: true }))

  it("leads from every page to pages, places and pictures that are there", async () => {
    const pages = (await readdir(out)).filter((f) => f.endsWith(".html"))
    expect(pages).toHaveLength(manual.pages.length + 2)
    const html = new Map(await Promise.all(pages.map(async (f) => [f, await readFile(join(out, f), "utf8")] as const)))
    const broken: string[] = []
    for (const [file, text] of html) {
      for (const [, link] of text.matchAll(/(?:href|src)="([^"]+)"/g)) {
        if (/^(https?:|\/$)/.test(link!)) continue
        const [path = "", place] = link!.replace(/^(\.|\/manual)\//, "").split("#")
        const name = path !== "" ? path : link!.startsWith("#") ? file : "index.html"
        const target = [name, `${name}.html`].find((f) => existsSync(join(out, f)))
        const there = target !== undefined && (place === undefined || html.get(target)?.includes(`id="${place}"`))
        if (!there) broken.push(`${file}: ${link}`)
      }
    }
    expect(broken).toEqual([])
  })

  it("has nothing in its pages that its rules for scripts and styles would stop", async () => {
    for (const file of ["index.html", "404.html", ...manual.pages.map((p) => `${p.slug}.html`)]) {
      const text = await readFile(join(out, file), "utf8")
      expect(text).toMatch(/^<!doctype html>\n<html lang="en"/)
      expect(text).toContain("<title")
      expect(text).not.toMatch(/<script(?![^>]* src=)|<style| style="| on\w+="/)
    }
  })

  it("has a line of words for whoever does not see a picture, and every picture is used", async () => {
    const text = guides[GUIDE]!
    const shown = [...text.matchAll(/!\[([^\]]*)\]\(images\/([^)]+)\)/g)]
    for (const [, alt] of shown) expect(alt!.length).toBeGreaterThan(20)
    expect(readdirSync(join(root, "docs", PICTURES)).filter((f) => !f.startsWith(".")).sort())
      .toEqual(shown.map((m) => m[2]!).sort())
  })

  it("can be searched, page by page and heading by heading", async () => {
    const entries = JSON.parse(await readFile(join(out, "search.json"), "utf8"))
    expect(entries).toEqual(JSON.parse(JSON.stringify(entriesOf(manual))))
    expect(entries.find((e: { href: string }) => e.href === "./approving").text).toContain("nothing is changed")
  })
})

it("is made anew for the image, and a release for a changed guide", () => {
  const dockerfile = readFileSync(join(root, "deploy/images/Dockerfile"), "utf8")
  const sent = readFileSync(join(root, "deploy/images/Dockerfile.dockerignore"), "utf8").split("\n")
  const push = readFileSync(join(root, "deploy/release/push.sh"), "utf8")
  for (const f of [GUIDE, ...GUIDES, PICTURES]) {
    expect(dockerfile, `docs/${f}`).toMatch(new RegExp(`^COPY .*docs/${f}`, "m"))
    expect(sent).toContain(`!docs/${f}`)
    expect(push, `docs/${f}`).toMatch(new RegExp(` docs/${f}( |$)`, "m"))
  }
})

it("fails for a link that leads nowhere, and says which", async () => {
  const wrong = Result.getOrThrow(
    manualOf({ ...guides, [GUIDE]: guides[GUIDE]!.replace("## Keys\n", "## Keys\n\n[here](#nowhere)\n") })
  )
  const failed = await Effect.runPromise(Effect.flip(filesOf(wrong)))
  expect(failed.title).toBe("Keys · User manual")
})
