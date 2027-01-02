import { Option, Result } from "effect"
import { type Markdown, MarkdownParser } from "effect/ui/html"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { GUIDE, GUIDES } from "../src/contents"
import { markdownHref, markdownOf, wantsMarkdown, written } from "../src/markdown"
import { linksOf, manualOf } from "../src/pages"

const root = new URL("../../../", import.meta.url).pathname
const manual = Result.getOrThrow(manualOf(
  Object.fromEntries([GUIDE, ...GUIDES].map((f) => [f, readFileSync(join(root, "docs", f), "utf8")]))
))
const files = markdownOf(manual)
const read = (text: string) => Result.getOrThrow(MarkdownParser.parseMarkdown(text)).blocks
const same = { href: (url: string) => url }

/** The blocks with each link as the Markdown pages have it. */
const led = <A>(value: A, to: (url: string) => string): A =>
  JSON.parse(JSON.stringify(value, (key, v) => key === "url" ? to(v) : v))

describe("the pages as Markdown", () => {
  it("say what the pages say, and nothing else", () => {
    for (const page of manual.pages) {
      const [title, ...blocks] = read(files.get(`${page.slug}.md`)!)
      expect(title).toMatchObject({ _tag: "Heading", level: 1, content: [{ value: page.title }] })
      expect(led(blocks, (url) => url), page.slug)
        .toEqual(led(page.blocks, (url) => markdownHref(manual, page, url)))
    }
  })

  it("lead to each other, to places that are there, and not back to the pages for people", () => {
    const agents = readFileSync(join(root, "apps/manual/site/AGENTS.md"), "utf8")
    const all = new Map([...files, ["AGENTS.md", agents]])
    const places = (name: string) =>
      read(all.get(name)!).flatMap((b) => b._tag === "Heading" ? [written([b], same).replace(/^#+ /, "")] : [])
    let followed = 0
    for (const [name, text] of all) {
      for (const link of linksOf(read(text))) {
        if (/^(https:|\.\/images\/)/.test(link)) continue
        const [path, place] = link.split("#")
        const target = path === "" ? name : path!.replace("./", "")
        expect([...all.keys()], `${name}: ${link}`).toContain(target)
        if (place !== undefined) {
          const slugs = places(target).map((t) =>
            t.toLowerCase().replaceAll(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-")
          )
          expect(slugs, `${name}: ${link}`).toContain(place)
        }
        followed++
      }
    }
    expect(followed).toBeGreaterThan(40)
    // The list of what there is names every chapter.
    for (const page of manual.pages) expect(files.get("llms.txt")).toContain(`(./${page.slug}.md)`)
  })

  it("keep what would be read as something else", () => {
    const text = [
      "a \\* \\_ \\[x\\] \\<b\\> \\& \\| \\~ \\\\ c",
      "\\# no heading\n\\- no item\n1\\. no number\n\\> no quote",
      "`` a`b `` and `c` and *d* and **e `f`** and ~~g~~",
      "3. three\n\n   more\n4. four\n   - below\n     - deeper",
      "- [x] done\n- [ ] not yet",
      "> said\n>\n> - twice",
      "| a | b |\n|:--|--:|\n| x\\|y | `c\\|d` |",
      "````md\n```\ncode\n```\n````",
      "[l](./x \"a \\\"b\\\"\") ![p](./y)",
      "---",
      "https://x.org/a_b and snake_case, \\_not so\\_",
      "wow\\![a](b) and ![c](d)"
    ]
    for (const t of text) expect(read(written(read(t), same)), t).toEqual(read(t))
  })

  it("keep a list item's code as it is", () => {
    const blocks: ReadonlyArray<Markdown.Block> = read("- x\n\n  ```\n  a\n\n    b\n  ```")
    expect(read(written(blocks, same))).toEqual(blocks)
    expect(Option.isNone((blocks[0] as Markdown.List).startNumber)).toBe(true)
  })
})

it("are sent to whoever asks for them first, by the same rule here and in the image", () => {
  const conf = readFileSync(join(root, "deploy/images/manual.nginx.conf"), "utf8")
  const rule = new RegExp(/"~\*([^"]*text\/markdown[^"]*)" "\.md"/.exec(conf)![1]!, "i")
  for (
    const [accept, wanted] of [
      ["text/markdown", true],
      ["text/markdown, text/html, */*", true],
      ["Text/Markdown;q=1.0, text/html;q=0.9", true],
      ["text/html, text/markdown;q=0.5", false],
      ["text/html,application/xhtml+xml,*/*;q=0.8", false],
      ["text/markdown; q=0", false],
      ["text/markdown;q=0.0, */*", false],
      ["text/markdown;q=0.9", true],
      ["text/markdown;q=0.9, */*;q=0.1", true],
      ["text/markdown;charset=utf-8;q=0.5, text/html", false],
      ["text/markdown;charset=utf-8, text/html", true],
      ["*/*", false],
      [undefined, false]
    ] as const
  ) {
    expect(wantsMarkdown(accept), accept).toBe(wanted)
    expect(rule.test(accept ?? ""), `nginx: ${accept}`).toBe(wanted)
  }
})
