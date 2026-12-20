// Lints the SQL of the migrations with Squawk (lock-heavy or unsafe changes: a NOT NULL column without a default, an
// index made without CONCURRENTLY, a rename, a drop). `mise run migration-lint`.
//   node packages/control-api/scripts/lint-migrations.mjs [--from <version>] [--all]
// Released migrations are never edited, so by default only those after the last one that was released are checked
// (FIRST_CHECKED); a finding in an older one cannot be fixed, and --all shows what Squawk would have said.
// A migration that must break a rule says so with a comment in its SQL, `-- squawk-ignore <rule>`, and a reason.
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const FIRST_CHECKED = 24
const args = process.argv.slice(2)
const from = args.includes("--all") ? 1 : Number(args[args.indexOf("--from") + 1] || FIRST_CHECKED)
const { migrations } = await import(fileURLToPath(new URL("../src/store/migration-list.ts", import.meta.url)))

const dir = mkdtempSync(join(tmpdir(), "migrations-"))
try {
  const files = migrations.filter((m) => m.version >= from).map((m) => {
    const file = join(dir, `${String(m.version).padStart(4, "0")}_${m.name.replace(/\W+/g, "_")}.sql`)
    writeFileSync(file, m.statements.map((s) => s.trim().replace(/;?$/, ";")).join("\n\n") + "\n")
    return file
  })
  if (files.length === 0) {
    console.log(`no migration from version ${from} on: nothing to lint`)
  } else {
    // Squawk's own rule that every file is one transaction is what our runner does too, so it is left on.
    const out = spawnSync("squawk", files, { stdio: "inherit" })
    if (out.error) throw new Error(`squawk did not start (${out.error.message}); install it with mise`)
    if (out.status !== 0) process.exitCode = out.status ?? 1
    else console.log(`${files.length} migration(s) from version ${from} on: squawk found nothing`)
  }
} finally {
  rmSync(dir, { recursive: true, force: true })
}
