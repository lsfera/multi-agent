import { Data, Effect, Option, Schema } from "effect"
import { Head, type View } from "effect/ui"
import { Html, HtmlHead, HtmlServer, Markdown } from "effect/ui/html"
import { hrefOf, isOutside, type Manual, type Page, slugOf, textOf } from "./pages"

// The manual's pages as HTML. They are finished here: nothing of effect/ui goes to the browser, which gets the page, one
// style sheet and a small script for the search (site/).

type H = Html.H<never>
type Content = View.Input<never>

/** A page that could not be made: a fault of this program, or a link that the tests did not ask about. */
export class NotMade extends Data.TaggedError("NotMade")<{ readonly title: string; readonly cause: unknown }> {}

/** A guide's blocks, their links leading within the manual where they can. `page`: the one they are on. */
const prose = (h: H, manual: Manual, page: Page | undefined, blocks: ReadonlyArray<Markdown.Block>) => {
  const to = (url: string) => {
    const href = hrefOf(manual, page, url)
    // The tests ask this of every link, so a guide with a broken one does not get this far.
    if (href === undefined) throw new Error(`docs/${page?.file}: ${url} leads nowhere`)
    return href
  }
  return Markdown.viewBlocks(
    h,
    { blocks },
    {
      views: {
        Link: (h, link, content) => {
          const href = to(link.url)
          return h.a.attr("href", href).attr("rel", isOutside(href) ? "noreferrer" : undefined).children(content)
        },
        // The picture itself opens large, for whoever wants to read what is on it.
        Image: (h, { alt, url }) =>
          h.a.class("picture").attr("href", to(url)).children(
            h.img.attrs({ src: to(url), alt, loading: "lazy" })
          ),
        Heading: (h, heading, content) => {
          const id = slugOf(textOf(heading.content))
          const of = heading.level <= 2 ? h.h2 : h.h3
          return of.attr("id", id).children(
            content,
            h.a.class("here").attrs({ href: `#${id}`, "aria-label": "Link to this section" }).children("#")
          )
        },
        // Wide ones scroll by themselves, so that the page does not.
        Table: (h, table, head, rows) =>
          h.div.class("table").attrs({ tabindex: "0", role: "region", "aria-label": tableName(table) }).children(
            h.table(h.thead(head), h.tbody.children(rows))
          ),
        CodeBlock: (h, { language, value }) =>
          h.pre.attrs({ tabindex: "0", "data-language": Option.getOrUndefined(language) }).children(h.code(value))
      }
    }
  )
}
const tableName = (table: Markdown.Table) =>
  `Table: ${table.headerRow.cells.map((c) => textOf(c.content)).filter((t) => t !== "").join(", ")}`

const chapters = (h: H, manual: Manual, page: Page | undefined) =>
  h.nav.class("chapters").attrs({ id: "chapters", "aria-label": "Chapters" }).children(
    manual.parts.map((part) =>
      h.div.children(
        h.p.class("part").children(part.title),
        h.ul.children(part.pages.map((p) =>
          h.li.children(
            h.a.attrs({ href: `./${p.slug}`, "aria-current": p === page ? "page" : undefined }).children(p.title)
          )
        ))
      )
    )
  )

const frame = (h: H, manual: Manual, page: Page | undefined, main: ReadonlyArray<Content>) =>
  h.div.class("manual").children(
    h.a.class("skip").attr("href", "#main").children("Skip to the text"),
    h.header(
      h.a.class("brand").attr("href", "./").children("Agent platform", h.span("User manual")),
      // Without its script there is no search, so the script shows it.
      h.form.class("search").attrs({ role: "search", hidden: "" }).children(
        h.input.attrs({
          type: "search",
          "aria-label": "Search the manual",
          "aria-controls": "found",
          placeholder: "Search the manual",
          autocomplete: "off"
        }),
        h.div.attrs({ id: "found", role: "status", hidden: "" })
      ),
      h.a.class("to-chapters").attr("href", "#chapters").children("Chapters"),
      h.a.class("to-console").attr("href", "/").children("Console")
    ),
    h.main.attrs({ id: "main", tabindex: "-1" }).children(...main),
    chapters(h, manual, page)
  )

const chapterPage = (h: H, manual: Manual, page: Page) => {
  const at = manual.pages.indexOf(page)
  const beside = (p: Page | undefined, label: string, rel: string) =>
    p && h.a.class(rel).attrs({ href: `./${p.slug}`, rel }).children(h.span(label), p.title)
  return [
    h.p.class("part").children(page.part),
    h.h1(page.title),
    page.sections.length > 2 && h.nav.class("sections").attr("aria-label", "On this page").children(
      h.ul.children(page.sections.map((s) => h.li.children(h.a.attr("href", `#${s.id}`).children(s.title))))
    ),
    prose(h, manual, page, page.blocks),
    h.nav.class("beside").attr("aria-label", "The chapters before and after").children(
      beside(manual.pages[at - 1], "Before", "prev"),
      beside(manual.pages[at + 1], "Next", "next")
    )
  ]
}

const firstPage = (h: H, manual: Manual) => [
  h.h1(manual.title),
  prose(h, manual, undefined, manual.intro),
  h.h2("Where to begin"),
  h.ul.class("cards").children(manual.roles.map((r) =>
    h.li.children(
      h.h3(r.role),
      h.p(r.about),
      h.ul.children(r.read.map((p) => h.li.children(h.a.attr("href", `./${p.slug}`).children(p.title))))
    )
  )),
  ...manual.parts.flatMap((part) => [
    h.h2(part.title),
    h.dl.children(
      part.pages.map((p) =>
        h.div.children(h.dt.children(h.a.attr("href", `./${p.slug}`).children(p.title)), h.dd(p.about))
      )
    )
  ])
]

const missingPage = (h: H) => [
  h.h1("There is no such page"),
  h.p("It may have had another name in an earlier version. Search for it, or choose a chapter.")
]

/** `markdown`: the file with the same words for programs. */
const document = (title: string, about: string, view: (h: H) => ReturnType<typeof frame>, markdown?: string) => {
  const Whole = Html.component({ name: "Manual", model: Schema.Struct({}), message: Schema.Never }).make({
    init: () => ({}),
    update: ($) => $.model,
    head: () => [HtmlHead.lang("en"), Head.title(title), HtmlHead.meta({ name: "description", content: about })],
    view
  })
  return Effect.gen(function*() {
    const page = yield* HtmlServer.renderToHtml(Whole, {}, { static: true })
    // What goes wrong in a view leaves its place empty and is only listed.
    const [failed] = page.failures
    if (failed !== undefined) return yield* Effect.fail(new NotMade({ title, cause: failed }))
    return `<!doctype html>
<html ${page.htmlAttributes}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${page.head}${markdown === undefined ? "" : `\n<link rel="alternate" type="text/markdown" href="./${markdown}">`}
<link rel="stylesheet" href="./colours.css">
<link rel="stylesheet" href="./manual.css">
<script src="./theme.js"></script>
<script type="module" src="./manual.js"></script>
</head>
<body>${page.html}</body>
</html>
`
  })
}

/** Every page of the manual, by the name of its file. */
export const filesOf = (manual: Manual) =>
  Effect.gen(function*() {
    const files = new Map<string, string>()
    files.set(
      "index.html",
      yield* document(
        manual.title,
        "How to use the console",
        (h) => frame(h, manual, undefined, firstPage(h, manual)),
        "index.md"
      )
    )
    for (const page of manual.pages) {
      files.set(
        `${page.slug}.html`,
        yield* document(
          `${page.title} · ${manual.title}`,
          page.about,
          (h) => frame(h, manual, page, chapterPage(h, manual, page)),
          `${page.slug}.md`
        )
      )
    }
    // Shown at whatever address was asked for, so what it leads to cannot be said from there.
    const missing = yield* document(
      `No such page · ${manual.title}`,
      "There is no such page",
      (h) => frame(h, manual, undefined, missingPage(h))
    )
    files.set("404.html", missing.replaceAll("\"./", "\"/manual/"))
    return files
  })
