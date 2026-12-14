import { secretsProvider } from "@agent-platform/arc-config"
import {
  catalogRoot,
  connectionFor,
  containerName,
  dockerCli,
  draftFromRegistry,
  inspectServer,
  install,
  loadEntry,
  template,
  uninstall
} from "@agent-platform/arc-mcp"
import { Cause, Data, Effect, Exit } from "effect"
import { mkdir, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { serve } from "./daemon"

class CatalogUnreadable
  extends Data.TaggedError("CatalogUnreadable")<{ readonly path: string; readonly cause?: unknown }>
{}

const USAGE = `mcp-catalog <command>
  list                                what the catalog holds
  add <id> [--registry <server-name>] draft a new entry (review and pin it before installing)
  install <id> [--tenant acme] [--secret slot=name ...] [--publish port] [--network n] [--database container]
  inspect <id> [--tenant acme]        what the installed server says about itself
  uninstall <id> [--tenant acme]      stop and remove the server (data is kept)
  serve                               install what the console has granted, until stopped
                                      (CONTROL_API_URL, INSTALLER_TOKEN)`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tenant: { type: "string", default: "acme" },
    registry: { type: "string" },
    publish: { type: "string" },
    secret: { type: "string", multiple: true, default: [] },
    network: { type: "string", default: "agent-platform_default" },
    database: { type: "string", default: "agent-platform-postgres-1" },
    "database-user": { type: "string", default: "platform" }
  }
})
const [command, id] = positionals
const say = (line: string) => Effect.sync(() => console.log(line))

const run = Effect.gen(function*() {
  if (command === "list") {
    for (
      const entry of yield* Effect.tryPromise({
        try: () => readdir(catalogRoot),
        catch: (cause) => new CatalogUnreadable({ path: catalogRoot, cause })
      })
    ) {
      const { entry: e, manifest } = yield* loadEntry(catalogRoot, entry)
      yield* say(`${e.id}  ${e.title} ${e.version}  tools: ${manifest.tools.map((t) => t.name).join(", ")}`)
    }
    return
  }
  if (command === "serve") {
    return yield* serve({
      apiUrl: process.env.CONTROL_API_URL ?? "http://localhost:8787",
      token: process.env.INSTALLER_TOKEN ?? "dev-installer",
      secrets: yield* secretsProvider(),
      network: values.network,
      database: { container: values.database, user: values["database-user"] },
      ...(values.publish ? { publish: Number(values.publish) } : {})
    })
  }
  if (!id) return yield* say(USAGE)
  switch (command) {
    case "add": {
      const draft = values.registry ? yield* draftFromRegistry(values.registry, id) : template(id)
      yield* Effect.tryPromise(async () => {
        await mkdir(join(catalogRoot, id), { recursive: true })
        await writeFile(join(catalogRoot, id, "entry.json"), `${JSON.stringify(draft, undefined, 2)}\n`, { flag: "wx" })
      })
      return yield* say(`drafted mcp-catalog/${id}/entry.json: pin the image, then add manifest.json`)
    }
    case "install": {
      const secretNames = Object.fromEntries(values.secret.map((s) => s.split("=", 2) as [string, string]))
      const loaded = yield* loadEntry(catalogRoot, id)
      yield* say(`${loaded.entry.title} ${loaded.entry.version} for ${values.tenant}`)
      const done = yield* install({
        loaded,
        tenant: values.tenant,
        secretNames,
        ...(values.publish ? { publish: Number(values.publish) } : {}),
        secrets: yield* secretsProvider(),
        network: values.network,
        database: { container: values.database, user: values["database-user"] },
        onStep: (s) => say(`  ok  ${s}`)
      })
      return yield* say(`installed ${done.name}`)
    }
    case "inspect": {
      const loaded = yield* loadEntry(catalogRoot, id)
      const out = yield* inspectServer(id, yield* connectionFor(loaded, values.tenant), yield* secretsProvider())
      return yield* say(JSON.stringify(out, undefined, 2))
    }
    case "uninstall": {
      const removed = yield* uninstall(id, values.tenant, dockerCli)
      return yield* say(removed ? `removed ${containerName(id, values.tenant)}` : "not installed")
    }
    default:
      return yield* say(USAGE)
  }
})

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  const error = Cause.squash(exit.cause)
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
}
