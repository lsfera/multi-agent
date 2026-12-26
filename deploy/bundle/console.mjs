// Builds the console for its image: the site in <out>/site, and which packages are in it in <out>/bundled/console.
//   node deploy/bundle/console.mjs <out dir>
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { keepNames } from "./bundled.mjs"

const console_ = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/console")
const { build } = createRequire(join(console_, "package.json"))("vite")
const out = process.argv[2] && resolve(process.argv[2])
if (!out) {
  console.error("usage: node deploy/bundle/console.mjs <out dir>")
  process.exit(2)
}
const files = new Set()
const seen = {
  name: "seen",
  generateBundle: (_, bundle) => {
    for (const chunk of Object.values(bundle)) {
      for (const [id, { renderedLength }] of Object.entries(chunk.modules ?? {})) {
        if (renderedLength > 0) files.add(id.replace(/^\0/, "").replace(/\?.*$/, ""))
      }
    }
  }
}
await build({ root: console_, build: { outDir: join(out, "site"), emptyOutDir: true }, plugins: [seen] })
console.log(await keepNames([...files], join(out, "bundled/console")), "packages")
