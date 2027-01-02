import { Cause, Data, Effect, Exit } from "effect"
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { extname, join, resolve } from "node:path"
import { GUIDE, GUIDES, PICTURES } from "./contents"
import { markdownOf, wantsMarkdown } from "./markdown"
import { entriesOf, manualOf } from "./pages"
import { filesOf } from "./view"

const USAGE = `the user manual, as a website
  build <folder>    make it there, whatever was in that folder
  serve             serve it on 127.0.0.1:5175 (MANUAL_PORT) under /manual/, made anew for each page asked for`

class Failed extends Data.TaggedError("Failed")<{ readonly message: string }> {}

const root = new URL("../../../", import.meta.url).pathname
const docs = join(root, "docs")
/** What the browser gets beside the pages. The colours, and the choice of light or dark, are the console's own. */
const ASSETS: Readonly<Record<string, string>> = {
  "AGENTS.md": join(root, "apps/manual/site/AGENTS.md"),
  "manual.css": join(root, "apps/manual/site/manual.css"),
  "manual.js": join(root, "apps/manual/site/manual.js"),
  "search.js": join(root, "apps/manual/site/search.js"),
  "colours.css": join(root, "apps/console/src/colours.css"),
  "theme.js": join(root, "apps/console/public/theme.js")
}

const io = <A>(what: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new Failed({ message: `${what}: ${cause}` }) })

const text = (path: string) => io(path, () => readFile(path, "utf8"))

/** Every file of the site but the pictures. */
const site = Effect.gen(function*() {
  const sources: Record<string, string> = {}
  for (const file of [GUIDE, ...GUIDES]) sources[file] = yield* text(join(docs, file))
  const manual = yield* Effect.fromResult(manualOf(sources))
  const files = yield* filesOf(manual)
  for (const [name, content] of markdownOf(manual)) files.set(name, content)
  files.set("search.json", JSON.stringify(entriesOf(manual)))
  for (const [name, path] of Object.entries(ASSETS)) files.set(name, yield* text(path))
  return files
})

const build = (out: string) =>
  Effect.gen(function*() {
    const files = yield* site
    yield* io(out, async () => {
      await rm(out, { recursive: true, force: true })
      await mkdir(out, { recursive: true })
      for (const [name, content] of files) await writeFile(join(out, name), content)
      await cp(join(docs, PICTURES), join(out, PICTURES), { recursive: true })
    })
    console.log(`${files.size} files in ${out}`)
  })

const TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".css": "text/css",
  ".js": "text/javascript",
  ".json": "application/json",
  ".png": "image/png"
}

/** What nginx says of each answer in the image, read from its settings, so that a page that breaks a rule does so here. */
const headers = Effect.map(
  text(join(root, "deploy/images/manual.nginx.conf")),
  (conf) => Object.fromEntries([...conf.matchAll(/add_header (\S+) "([^"]*)"/g)].map((m) => [m[1]!, m[2]!]))
)

const pathOf = (url: string) => {
  try {
    return decodeURIComponent(new URL(url, "http://manual").pathname)
  } catch {
    return undefined // "/%", which a browser sends as it is
  }
}

const serve = (port: number) =>
  Effect.gen(function*() {
    const said = yield* headers
    yield* site // a guide that cannot be read is said at the start, not at the first page
    const server = createServer((request, response) => {
      const answer = (status: number, type: string, body: string | Buffer) =>
        void response.writeHead(status, { ...said, "content-type": type }).end(body)
      const path = pathOf(request.url ?? "/")
      if (path === undefined) return answer(400, "text/plain", "This is no address.")
      if (!path.startsWith("/manual/")) return void response.writeHead(302, { location: "/manual/" }).end()
      const name = path.slice("/manual/".length) || "index.html"
      void Effect.runPromise(Effect.gen(function*() {
        if (name.startsWith(`${PICTURES}/`)) {
          const pictures = yield* io(PICTURES, () => readdir(join(docs, PICTURES)))
          const picture = pictures.find((p) => name === `${PICTURES}/${p}`)
          if (picture) {
            return answer(200, TYPES[extname(picture)] ?? "", yield* io(name, () => readFile(join(docs, name))))
          }
        }
        const files = yield* site
        const asked = wantsMarkdown(request.headers.accept) ? [name === "index.html" ? "index.md" : `${name}.md`] : []
        const at = [...asked, name, `${name}.html`].find((f) => files.has(f))
        return at === undefined
          ? answer(404, TYPES[".html"]!, files.get("404.html")!)
          : answer(200, TYPES[extname(at)] ?? "text/plain", files.get(at)!)
      })).catch((e: unknown) => answer(500, "text/plain", String(e)))
    })
    yield* Effect.callback<void, Failed>((resume) => {
      server.once("error", (e) => resume(Effect.fail(new Failed({ message: e.message }))))
      server.listen(port, "127.0.0.1", () => resume(Effect.void))
    })
    console.log(`the user manual is at http://127.0.0.1:${port}/manual/`)
    return yield* Effect.never
  })

const [command, folder] = process.argv.slice(2)
const run = command === "serve" && folder === undefined
  ? serve(Number(process.env.MANUAL_PORT ?? 5175))
  : command === "build" && folder !== undefined
  ? build(resolve(folder))
  : Effect.fail(new Failed({ message: USAGE }))

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  const failed = Cause.squash(exit.cause)
  console.error(failed instanceof Error ? failed.message : failed)
  process.exit(1)
}
