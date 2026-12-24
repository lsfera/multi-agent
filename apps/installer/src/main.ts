import { secretsProvider } from "@agent-platform/arc-config"
import {
  catalogRoot,
  connectionFor,
  containerName,
  draftFromRegistry,
  entryIds,
  inspectServer,
  install,
  loadEntry,
  loadInstalledEntry,
  template,
  uninstall
} from "@agent-platform/arc-mcp"
import { Cause, Effect, Exit } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { serve } from "./daemon"

const USAGE = `mcp-catalog <command>
  list                                what the catalog holds
  add <id> [--registry <server-name>] draft a new entry (review and pin it before installing)
  install <id> [--tenant acme] [--secret slot=name ...] [--publish port] [--database container]
  inspect <id> [--tenant acme]        what the installed server says about itself
  uninstall <id> [--tenant acme]      stop and remove the server (data is kept)
  serve                               install what the console has granted, until stopped
                                      (CONTROL_API_URL, INSTALLER_TOKEN)
What an installed server may reach is in its entry: --closed-network, --open-network and --network name the Docker
networks behind "closed", "open" and "platform".`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tenant: { type: "string", default: "acme" },
    registry: { type: "string" },
    publish: { type: "string" },
    secret: { type: "string", multiple: true, default: [] },
    network: { type: "string", default: "agent-platform_default" },
    "closed-network": { type: "string", default: "agent-platform_mcp" },
    "open-network": { type: "string", default: "agent-platform-mcp-open" },
    database: { type: "string", default: "agent-platform-postgres-1" },
    "database-user": { type: "string", default: "platform" }
  }
})
const [command, id] = positionals
const networks = {
  closed: values["closed-network"],
  open: values["open-network"],
  platform: values.network
}
const say = (line: string) => Effect.sync(() => console.log(line))

const run = Effect.gen(function*() {
  if (command === "list") {
    for (const entry of yield* entryIds(catalogRoot)) {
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
      networks,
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
      const loaded = yield* loadInstalledEntry(catalogRoot, id)
      yield* say(`${loaded.entry.title} ${loaded.entry.version} for ${values.tenant}`)
      const done = yield* install({
        loaded,
        tenant: values.tenant,
        secretNames,
        ...(values.publish ? { publish: Number(values.publish) } : {}),
        secrets: yield* secretsProvider(),
        networks,
        database: { container: values.database, user: values["database-user"] },
        onStep: (s) => say(`  ok  ${s}`)
      })
      return yield* say(`installed ${done.name}`)
    }
    case "inspect": {
      const loaded = yield* loadEntry(catalogRoot, id)
      // A hosted server is asked with the key under its default secret name.
      const keySecret = loaded.kind === "hosted" ? loaded.entry.hosted.key?.defaultName : undefined
      const connection = yield* connectionFor(loaded, values.tenant, { keySecret })
      const out = yield* inspectServer(id, connection, yield* secretsProvider())
      return yield* say(JSON.stringify(out, undefined, 2))
    }
    case "uninstall": {
      const removed = yield* uninstall(id, values.tenant)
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
