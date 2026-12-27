import { Data, Result } from "effect"
import { Markdown, MarkdownParser } from "effect/ui/html"
import { posix } from "node:path"
import { GUIDE, GUIDES, PARTS, PICTURES, REPOSITORY, ROLES } from "./contents"

// From the guides in docs/ to the manual's pages: which there are, where each link of a guide leads among them, and what
// the search knows of each. Nothing here reads a file or writes one.

/** A guide that cannot be made into pages: what is wrong, and where. */
export class BadGuide extends Data.TaggedError("BadGuide")<{ readonly file: string; readonly reason: string }> {
  override get message() {
    return `docs/${this.file}: ${this.reason}`
  }
}

/** The guides' text, by the name of their file in docs/. */
export type Sources = Readonly<Record<string, string>>

export interface Section {
  readonly id: string
  readonly title: string
}
export interface Page {
  /** Its address, and the name of its file. */
  readonly slug: string
  readonly title: string
  readonly about: string
  readonly part: string
  /** The guide it is from: links in it are read from there. */
  readonly file: string
  readonly blocks: ReadonlyArray<Markdown.Block>
  /** Its headings below the title. */
  readonly sections: ReadonlyArray<Section>
}
export interface Role {
  readonly role: string
  /** What the guide says that it is for. */
  readonly about: string
  readonly read: ReadonlyArray<Page>
}
export interface Manual {
  readonly title: string
  /** What the guide says of itself before its first section. */
  readonly intro: ReadonlyArray<Markdown.Block>
  readonly parts: ReadonlyArray<{ readonly title: string; readonly pages: ReadonlyArray<Page> }>
  /** All of them, in the order one reads them. */
  readonly pages: ReadonlyArray<Page>
  readonly roles: ReadonlyArray<Role>
}

/** What is written, without how. */
export const textOf = (content: ReadonlyArray<Markdown.Inline>): string =>
  content.map((i) =>
    i._tag === "Text" || i._tag === "InlineCode"
      ? i.value
      : i._tag === "HardBreak"
      ? " "
      : i._tag === "Image"
      ? "" // what it shows is in the text beside it
      : textOf(i.content)
  ).join("").replaceAll(/\s+/g, " ")

/** The address of a heading, as GitHub makes it: the guides' own links count on that. */
export const slugOf = (heading: string) =>
  heading.toLowerCase().replaceAll(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-")

const parsed = (file: string, sources: Sources): Result.Result<Markdown.Document, BadGuide> => {
  const source = sources[file]
  if (source === undefined) return Result.fail(new BadGuide({ file, reason: "is not there" }))
  return Result.mapError(MarkdownParser.parseMarkdown(source), (e) => new BadGuide({ file, reason: e.message }))
}

interface Cut {
  readonly title: string
  readonly blocks: ReadonlyArray<Markdown.Block>
}
/** What stands before the first heading of this level, and then each of them with what is under it. */
const cutAt = (level: Markdown.HeadingLevel, blocks: ReadonlyArray<Markdown.Block>) => {
  const before: Array<Markdown.Block> = []
  const cuts: Array<{ title: string; blocks: Array<Markdown.Block> }> = []
  for (const b of blocks) {
    if (b._tag === "Heading" && b.level === level) cuts.push({ title: textOf(b.content), blocks: [] })
    else (cuts.at(-1)?.blocks ?? before).push(b)
  }
  return { before, cuts: cuts as ReadonlyArray<Cut> }
}

const sectionsOf = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<Section> =>
  blocks.flatMap((b) => {
    if (b._tag !== "Heading") return []
    const title = textOf(b.content)
    return [{ id: slugOf(title), title }]
  })

/** The first two cells of each row of the tables: how the guide lists the roles, among others. */
const rowsOf = (blocks: ReadonlyArray<Markdown.Block>) =>
  new Map(
    blocks.flatMap((b) => b._tag === "Table" ? b.bodyRows : []).map((r) =>
      [textOf(r.cells[0]?.content ?? []), textOf(r.cells[1]?.content ?? [])] as const
    )
  )

/** The manual, or the first thing in a guide that is in its way. */
export const manualOf = (sources: Sources): Result.Result<Manual, BadGuide> =>
  Result.gen(function*() {
    const guide = yield* parsed(GUIDE, sources)
    const { before, cuts } = cutAt(2, guide.blocks)
    const [title, ...rest] = before
    if (title?._tag !== "Heading" || title.level !== 1) {
      return yield* Result.fail(new BadGuide({ file: GUIDE, reason: "does not begin with its title" }))
    }
    const own = new Map<string, Cut & { readonly file: string }>()
    for (const cut of cuts) own.set(cut.title, { ...cut, file: GUIDE })
    for (const file of GUIDES) {
      const { before: none, cuts: [whole, ...more] } = cutAt(1, (yield* parsed(file, sources)).blocks)
      if (none.length > 0 || whole === undefined || more.length > 0) {
        return yield* Result.fail(new BadGuide({ file, reason: "needs one title, and that first" }))
      }
      own.set(file, { ...whole, file })
    }

    const left = new Set(own.keys())
    const parts: Array<Manual["parts"][number]> = []
    for (const part of PARTS) {
      const pages: Array<Page> = []
      for (const { about, of } of part.chapters) {
        const cut = own.get(of)
        if (!cut || !left.delete(of)) {
          return yield* Result.fail(
            new BadGuide({ file: GUIDE, reason: `contents.ts names "${of}", which is no section, or was named before` })
          )
        }
        pages.push({ ...cut, slug: slugOf(cut.title), about, part: part.title, sections: sectionsOf(cut.blocks) })
      }
      parts.push({ title: part.title, pages })
    }
    const [forgotten] = left
    if (forgotten !== undefined) {
      return yield* Result.fail(new BadGuide({ file: GUIDE, reason: `contents.ts does not name "${forgotten}"` }))
    }

    const pages = parts.flatMap((p) => p.pages)
    const page = (heading: string) => pages.find((p) => p.title === heading)
    const listed = new Map(pages.flatMap((p) => [...rowsOf(p.blocks)]))
    const roles: Array<Role> = []
    for (const { read, role } of ROLES) {
      const about = listed.get(role)
      const theirs = read.flatMap((heading) => page(heading) ?? [])
      if (about === undefined || theirs.length !== read.length) {
        return yield* Result.fail(
          new BadGuide({ file: GUIDE, reason: `does not have what contents.ts says of ${role}` })
        )
      }
      roles.push({ role, about, read: theirs })
    }
    return {
      title: textOf(title.content),
      // Its own list of what is in it is for whoever reads the file: the manual has a better one.
      intro: rest.filter((b) => b._tag !== "List"),
      parts,
      pages,
      roles
    }
  })

/** Whether a link leads out of the manual. */
export const isOutside = (href: string) => /^[a-z]+:/i.test(href)

/**
 * Where a link in a guide leads in the manual: to a chapter, to a place on the same page, or, for a file that is no part
 * of it, to the repository. Addresses are relative, so that the manual works under any path.
 */
export const hrefOf = (manual: Manual, page: Page | undefined, url: string): string | undefined => {
  if (isOutside(url)) return url
  const file = page?.file ?? GUIDE
  const [path = "", place] = url.split("#")
  const target = path === "" ? file : posix.normalize(path)
  if (target === GUIDE) {
    if (place === undefined) return "./"
    const chapter = manual.pages.find((p) => p.file === GUIDE && (p.slug === place || has(p, place)))
    return chapter && (chapter.slug === place ? `./${place}` : `./${chapter.slug}#${place}`)
  }
  const guide = manual.pages.find((p) => p.file === target)
  if (guide) {
    if (place === undefined) return `./${guide.slug}`
    if (!has(guide, place)) return undefined
    return guide === page ? `#${place}` : `./${guide.slug}#${place}`
  }
  if (target.startsWith(`${PICTURES}/`)) return `./${target}`
  return new URL(posix.join("docs", path) + (place === undefined ? "" : `#${place}`), REPOSITORY).href
}
const has = (page: Page, id: string) => page.sections.some((s) => s.id === id)

/** Every link and picture of some blocks, as written. */
export const linksOf = (blocks: ReadonlyArray<Markdown.Block>): ReadonlyArray<string> => {
  const inline = (all: ReadonlyArray<Markdown.Inline>): ReadonlyArray<string> =>
    all.flatMap((i) => [
      ...(i._tag === "Link" || i._tag === "Image" ? [i.url] : []),
      ...("content" in i ? inline(i.content) : [])
    ])
  return walk(blocks, inline)
}

/** The text of blocks: paragraphs, items, cells and code, in order. */
const wordsOf = (blocks: ReadonlyArray<Markdown.Block>) =>
  walk(blocks, (all) => [textOf(all).trim()], (code) => [code.trim()]).filter((t) => t !== "")

const walk = <A>(
  blocks: ReadonlyArray<Markdown.Block>,
  inline: (all: ReadonlyArray<Markdown.Inline>) => ReadonlyArray<A>,
  code: (value: string) => ReadonlyArray<A> = () => []
): ReadonlyArray<A> =>
  blocks.flatMap((b): ReadonlyArray<A> => {
    switch (b._tag) {
      case "Heading":
      case "Paragraph":
        return inline(b.content)
      case "CodeBlock":
        return code(b.value)
      case "List":
        return b.items.flatMap((i) => walk(i.blocks, inline, code))
      case "Blockquote":
      case "Island":
        return walk(b.blocks, inline, code)
      case "Table":
        return [b.headerRow, ...b.bodyRows].flatMap((r) => r.cells.flatMap((c) => inline(c.content)))
      case "ThematicBreak":
        return []
    }
  })

/** What the search looks through: a page, or a part of one under a heading of its own. */
export interface Entry {
  readonly href: string
  readonly page: string
  /** The heading it stands under, when that is not the page's title. */
  readonly under?: string
  readonly text: string
}
export const entriesOf = (manual: Manual): ReadonlyArray<Entry> =>
  manual.pages.flatMap((p) => {
    const parts: Array<{ href: string; under?: string; blocks: Array<Markdown.Block> }> = [
      { href: `./${p.slug}`, blocks: [] }
    ]
    for (const b of p.blocks) {
      if (b._tag !== "Heading") parts.at(-1)!.blocks.push(b)
      else {
        const under = textOf(b.content)
        parts.push({ href: `./${p.slug}#${slugOf(under)}`, under, blocks: [] })
      }
    }
    return parts.filter((x) => x.under !== undefined || x.blocks.length > 0)
      .map(({ blocks, ...part }) => ({ ...part, page: p.title, text: wordsOf(blocks).join(" · ") }))
  })
