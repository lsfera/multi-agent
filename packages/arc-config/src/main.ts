import { Cause, Effect, Exit } from "effect"
import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import * as admin from "./postgres"
import { databaseFor, encryptionKey, ProviderError } from "./providers"

// Writes what the postgres providers read. Secret values come from stdin, never from the command line.

const USAGE = `platform-config, for the postgres providers
  init                              create the tables
  secret set <name> [--next]        value from stdin
  secret rm <name> [--next]
  secret list                       names only
  rekey                             seal every value with SECRETS_KEY (old one in SECRETS_KEY_PREVIOUS)
  grant-reader <role>               SELECT on both tables for an existing database role
  config put <name> <file>          name is scopes.json, jobs/<id>.job.json or agents/<id>.spec.json
  config rm <name>
  config list`

const say = (line: string) => Effect.sync(() => console.log(line))

const stdin = Effect.tryPromise({
  try: async () => {
    let text = ""
    for await (const chunk of process.stdin.setEncoding("utf8")) text += chunk
    return text.replace(/\r?\n$/, "")
  },
  catch: () => new ProviderError({ reason: "cannot read stdin" })
})

const run = Effect.gen(function*() {
  const args = process.argv.slice(2)
  const slot: admin.Slot = args.includes("--next") ? "next" : "current"
  const [group, command, name, file] = args.filter((a) => a !== "--next")
  const secrets = () => databaseFor(process.env, "SECRETS_DATABASE_URL")
  const config = () => databaseFor(process.env, "CONFIG_DATABASE_URL")

  if (group === "grant-reader" && command) {
    yield* admin.grantReader(yield* secrets(), command, "platform_secrets")
    yield* admin.grantReader(yield* config(), command, "platform_config")
    return yield* say(`${command} can read`)
  }
  switch (`${group ?? ""} ${command ?? ""}`.trim()) {
    case "init": {
      yield* admin.ensureTables(yield* secrets())
      yield* admin.ensureTables(yield* config())
      return yield* say("tables are there")
    }
    case "rekey": {
      const key = yield* encryptionKey(process.env)
      const previous = yield* encryptionKey(process.env, "SECRETS_KEY_PREVIOUS")
      const changed = yield* admin.rekeySecrets(yield* secrets(), key, previous)
      return yield* say(`${changed} value(s) sealed with the new key`)
    }
    case "secret set": {
      if (!name) break
      if (process.stdin.isTTY) {
        return yield* Effect.fail(
          new ProviderError({ reason: `pipe the value in: printf %s "$VALUE" | platform-config secret set ${name}` })
        )
      }
      const key = yield* encryptionKey(process.env)
      const db = yield* secrets()
      yield* admin.ensureTables(db)
      yield* admin.putSecret(db, key, name, yield* stdin, slot)
      return yield* say(`stored ${name} (${slot})`)
    }
    case "secret rm": {
      if (!name) break
      const removed = yield* admin.removeSecret(yield* secrets(), name, slot)
      return yield* say(removed ? `removed ${name} (${slot})` : "no such secret")
    }
    case "secret list":
      return yield* say(JSON.stringify(yield* admin.listSecrets(yield* secrets()), undefined, 2))
    case "config put": {
      if (!name || !file) break
      // pnpm runs this in the package folder; INIT_CWD is where the command was typed.
      const path = resolve(process.env.INIT_CWD ?? process.cwd(), file)
      const body = yield* Effect.tryPromise({
        try: () => readFile(path, "utf8"),
        catch: () => new ProviderError({ reason: `cannot read ${path}` })
      })
      const db = yield* config()
      yield* admin.ensureTables(db)
      yield* admin.putDocument(db, name, body)
      return yield* say(`stored ${name}`)
    }
    case "config rm": {
      if (!name) break
      const removed = yield* admin.removeDocument(yield* config(), name)
      return yield* say(removed ? `removed ${name}` : "no such document")
    }
    case "config list":
      return yield* say(JSON.stringify(yield* admin.listDocuments(yield* config()), undefined, 2))
  }
  return yield* say(USAGE)
})

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  console.error(Cause.pretty(exit.cause))
  process.exitCode = 1
}
