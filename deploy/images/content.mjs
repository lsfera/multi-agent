// Puts together what the content image holds (deploy/images/Dockerfile): what the platform reads from disk, for every
// tenant of this repository or only for those named, so that an installation carries nothing of the others'.
//
//   node content.mjs <repository> <to> [tenant ...]
//
// For the tenants named, what each is listed for in config/scopes.json decides: their folders in tenants/, their part of
// scopes.json, and the common skills, data sources and peers that one of them has. The common agents, the catalog of MCP
// servers and the packs are offered to any tenant, so they are always there: nothing of one customer's belongs in them.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

const EVERYONES = ["agents/specs", "mcp-catalog", "packs"]
/** Folders with a folder for each thing, and the list in scopes.json that gives a tenant one. */
const LISTED = { skills: "skills", "db-catalog": "databases", "peer-catalog": "peers" }

export const assemble = (from, to, only = []) => {
  const scopes = JSON.parse(readFileSync(join(from, "config/scopes.json"), "utf8"))
  const unknown = only.filter((t) => !Object.hasOwn(scopes.tenants, t))
  if (unknown.length > 0) throw new Error(`not a tenant of config/scopes.json: ${unknown.join(", ")}`)
  const folders = readdirSync(join(from, "tenants"), { withFileTypes: true }).filter((f) => f.isDirectory())
  const stray = folders.map((f) => f.name).filter((t) => !Object.hasOwn(scopes.tenants, t))
  if (stray.length > 0) {
    throw new Error(`tenants/ has a folder for no tenant of config/scopes.json: ${stray.join(", ")}`)
  }

  const all = only.length === 0
  const tenants = Object.entries(scopes.tenants).filter(([t]) => all || only.includes(t))
  const copy = (path) => cpSync(join(from, path), join(to, path), { recursive: true })

  for (const path of EVERYONES) copy(path)
  mkdirSync(join(to, "tenants"), { recursive: true }) // there even when no tenant has content of its own
  for (const [t] of tenants) if (existsSync(join(from, "tenants", t))) copy(join("tenants", t))
  for (const [folder, list] of Object.entries(LISTED)) {
    mkdirSync(join(to, folder), { recursive: true })
    const listed = new Set(tenants.flatMap(([, has]) => has[list] ?? []))
    for (const entry of readdirSync(join(from, folder), { withFileTypes: true })) {
      if (entry.isDirectory() && (all || listed.has(entry.name))) copy(join(folder, entry.name))
    }
  }
  mkdirSync(join(to, "config"), { recursive: true })
  writeFileSync(
    join(to, "config/scopes.json"),
    `${JSON.stringify({ ...scopes, tenants: Object.fromEntries(tenants) }, null, 2)}\n`
  )
  return tenants.map(([t]) => t)
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [from, to, ...only] = process.argv.slice(2)
  console.log(`content for ${assemble(from, to, only).join(", ")}`)
}
