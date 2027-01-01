import { Option } from "effect"
import type { Markdown } from "effect/ui/html"
import { hrefOf, isOutside, type Manual, type Page } from "./pages"

// The manual's pages as Markdown, for whoever reads them with a program: the same words as the pages for people, without
// what is around them. Written from what was parsed, as a chapter is a part of a guide and its links lead elsewhere here.

/** What would be read as more than the character it is. */
const plain = (text: string) =>
  text.replaceAll(/[\\`*[\]<>~|&]/g, "\\$&")
    .replaceAll(/(?<![\p{L}\p{N}])_|_(?![\p{L}\p{N}])/gu, "\\_") // within a word it is no mark
    .replaceAll(/^(\s*)([-+#]+)(?=\s|$)/gm, "$1\\$2")
    .replaceAll(/^(\s*\d+)([.)])(?=\s|$)/gm, "$1\\$2")

/** More backticks than there are in a row in the text, and at least so many. */
const fence = (text: string, least: number) =>
  "`".repeat(Math.max(least, 1 + Math.max(0, ...[...text.matchAll(/`+/g)].map((m) => m[0].length))))

const titled = (title: Option.Option<string>) =>
  Option.match(title, { onNone: () => "", onSome: (t) => ` "${t.replaceAll(/["\\]/g, "\\$&")}"` })

interface To {
  readonly href: (url: string) => string
  readonly inTable?: boolean
}

const inline = (all: ReadonlyArray<Markdown.Inline>, to: To): string =>
  all.map((i, n) => {
    switch (i._tag) {
      case "Text": {
        const text = all[n + 1]?._tag === "Link" ? plain(i.value).replace(/!$/, "\\!") : plain(i.value)
        return to.inTable ? text.replaceAll("\n", " ") : text
      }
      case "InlineCode": {
        const ticks = fence(i.value, 1)
        const pad = /^`|`$/.test(i.value) ? " " : ""
        const code = `${ticks}${pad}${i.value}${pad}${ticks}`
        return to.inTable ? code.replaceAll("|", "\\|") : code
      }
      case "HardBreak":
        return "\\\n"
      case "Emphasis":
        return `*${inline(i.content, to)}*`
      case "Strong":
        return `**${inline(i.content, to)}**`
      case "Strikethrough":
        return `~~${inline(i.content, to)}~~`
      case "Link":
        return `[${inline(i.content, to)}](${to.href(i.url)}${titled(i.title)})`
      case "Image":
        return `![${plain(i.alt)}](${to.href(i.url)}${titled(i.title)})`
      case "InlineIsland":
        return inline(i.content, to) // the guides have none: one is refused when they are read
    }
  }).join("")

const indented = (text: string, by: string) => text.replaceAll(/\n(?=[^\n])/g, `\n${by}`)

const LINE: Readonly<Record<Markdown.Alignment, string>> = { None: "---", Left: ":--", Center: ":-:", Right: "--:" }

const block = (b: Markdown.Block, to: To): string => {
  switch (b._tag) {
    case "Heading":
      return `${"#".repeat(b.level)} ${inline(b.content, to)}`
    case "Paragraph":
      return inline(b.content, to)
    case "CodeBlock": {
      const ticks = fence(b.value, 3)
      const info = [b.language, b.meta].flatMap(Option.toArray).join(" ")
      return `${ticks}${info}\n${b.value}\n${ticks}`
    }
    case "List":
      return b.items.map((item, n) => {
        const mark = b.isOrdered ? `${Option.getOrElse(b.startNumber, () => 1) + n}. ` : "- "
        const done = Option.match(item.checked, { onNone: () => "", onSome: (c) => c ? "[x] " : "[ ] " })
        return `${mark}${done}${indented(written(item.blocks, to), " ".repeat(mark.length))}`
      }).join("\n")
    case "Blockquote":
      return written(b.blocks, to).replaceAll(/^/gm, "> ")
    case "ThematicBreak":
      return "---"
    case "Table": {
      const row = (r: Markdown.TableRow) =>
        `| ${r.cells.map((c) => inline(c.content, { ...to, inTable: true })).join(" | ")} |`
      return [row(b.headerRow), `|${b.alignments.map((a) => LINE[a]).join("|")}|`, ...b.bodyRows.map(row)].join("\n")
    }
    case "Island":
      return written(b.blocks, to)
  }
}

/** Blocks as Markdown. `href`: where a link leads from there. */
export const written = (blocks: ReadonlyArray<Markdown.Block>, to: To): string =>
  blocks.map((b) => block(b, to)).join("\n\n")

/** Where a link of a guide leads in these files: to a chapter's Markdown, where it leads to a chapter. */
export const markdownHref = (manual: Manual, page: Page | undefined, url: string): string => {
  const href = hrefOf(manual, page, url)
  // The pages for people are made first, and a link that leads nowhere fails those.
  if (href === undefined) throw new Error(`docs/${page?.file}: ${url} leads nowhere`)
  if (isOutside(href) || href.startsWith("#") || href.startsWith("./images/")) return href
  const [path, place] = href.split("#")
  return `${path === "./" ? "./index" : path}.md${place === undefined ? "" : `#${place}`}`
}

const listed = (pages: ReadonlyArray<Page>, about: boolean) =>
  pages.map((p) => `- [${plain(p.title)}](./${p.slug}.md)${about ? `: ${plain(p.about)}` : ""}`).join("\n")

/** The chapters by part, each with a line about it. */
const contents = (manual: Manual) => manual.parts.map((p) => `## ${p.title}\n\n${listed(p.pages, true)}`).join("\n\n")

/** Each page again as Markdown, and llms.txt (llmstxt.org), which says what there is. By the names of their files. */
export const markdownOf = (manual: Manual): ReadonlyMap<string, string> => {
  const to = (page: Page | undefined) => ({ href: (url: string) => markdownHref(manual, page, url) })
  const intro = written(manual.intro, to(undefined))
  const roles = manual.roles.map((r) => `### ${r.role}\n\n${plain(r.about)}\n\n${listed(r.read, false)}`).join("\n\n")
  return new Map([
    ["index.md", `# ${manual.title}\n\n${intro}\n\n## Where to begin\n\n${roles}\n\n${contents(manual)}\n`],
    ...manual.pages.map((p) => [`${p.slug}.md`, `# ${plain(p.title)}\n\n${written(p.blocks, to(p))}\n`] as const),
    [
      "llms.txt",
      `# Agent platform: ${manual.title.toLowerCase()}\n\n> How people use the platform's console: approving what agents do, starting `
      + `them, building them and admitting their jobs.\n\nHow to read this site with a program: [AGENTS.md](./AGENTS.md)\n\n`
      + `${contents(manual)}\n`
    ]
  ])
}

/** Whether a caller asks for Markdown rather than takes it as second best to a page. deploy/images/manual.nginx.conf says the same. */
export const wantsMarkdown = (accept: string | undefined) =>
  /text\/markdown(?![^,]*;\s*q=0)|^(?!.*text\/html).*text\/markdown(?![^,]*;\s*q=0(\.0*)?\s*(,|$))/i.test(accept ?? "")
