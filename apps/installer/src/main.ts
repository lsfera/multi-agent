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
import { Cause, Config, Effect, Exit } from "effect"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { accountsOf } from "./accounts"
import { serve } from "./daemon"
import { issuerConfig } from "./issuer"

const USAGE = `mcp-catalog <command>
  list                                what the catalog holds
  add <id> [--registry <server-name>] draft a new entry (review and pin it before installing)
  install <id> [--tenant acme] [--secret slot=name ...] [--publish port] [--database container]
  inspect <id> [--tenant acme]        what the installed server says about itself
  uninstall <id> [--tenant acme]      stop and remove the server (data is kept)
  serve                               keep installed what the console has granted, until stopped
                                      (CONTROL_API_URL, INSTALLER_TOKEN; HOST_NAME: this machine's name)
  serve --tenants <folder>            the same on a worker machine, for the tenants with a folder there. Their workers are
                                      stopped after WORKER_QUIET_MINUTES with nothing to do (0: never), and started again
  issuer --tenants <folder> --to <file>  the settings of the token issuer (Dex) on that machine
                                      (MCP_OIDC_ISSUER: its address; MCP_OIDC_CLIENT_KEY: the tenants' secret)
What an installed server may reach is in its entry: --closed-network, --open-network and --network name the Docker
networks behind "closed", "open" and "platform".`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    tenant: { type: "string", default: "acme" },
    registry: { type: "string" },
    publish: { type: "string" },
    tenants: { type: "string" },
    to: { type: "string" },
    secret: { type: "string", multiple: true, default: [] },
    network: { type: "string", default: "agent-platform_default" },
    "closed-network": { type: "string", default: "agent-platform_mcp" },
    "open-network": { type: "string", default: "agent-platform-mcp-open" },
    database: { type: "string", default: "agent-platform-postgres-1" },
    "database-user": { type: "string", default: "platform" }
  }
})
const [command, id] = positionals
const root = process.env.CATALOG_DIR ?? catalogRoot
const networks = {
  closed: values["closed-network"],
  open: values["open-network"],
  platform: values.network
}
const say = (line: string) => Effect.sync(() => console.log(line))

const run = Effect.gen(function*() {
  if (command === "list") {
    for (const entry of yield* entryIds(root)) {
      const { entry: e, manifest } = yield* loadEntry(root, entry)
      yield* say(`${e.id}  ${e.title} ${e.version}  tools: ${manifest.tools.map((t) => t.name).join(", ")}`)
    }
    return
  }
  if (command === "serve") {
    const host = process.env.HOST_NAME ?? "local"
    const wellFile = process.env.WELL_FILE
    if (values.tenants) {
      const { accounts, tenants } = yield* accountsOf(values.tenants)
      yield* say(`${host}: tool servers of ${accounts.map((a) => a.tenant).join(", ") || "no tenant"}`)
      // The machine is its workers' alone: no network of the platform's, and no database to set up.
      const { platform: _, ...own } = networks
      const quiet = yield* Config.Number("WORKER_QUIET_MINUTES").pipe(Config.withDefault(0))
      if (!(quiet >= 0)) {
        return yield* Effect.fail(new Error("WORKER_QUIET_MINUTES is a number of minutes, or 0 for never"))
      }
      return yield* serve({ host, owner: "this-machine", networks: own, root }, accounts, {
        tenants,
        wellFile,
        quietMs: quiet === 0 ? undefined : quiet * 60_000
      })
    }
    const apiUrl = process.env.CONTROL_API_URL ?? "http://localhost:8787"
    return yield* serve(
      {
        host,
        owner: apiUrl, // several platforms may share a developer's Docker
        networks,
        database: { container: values.database, user: values["database-user"] },
        root,
        ...(values.publish ? { publish: Number(values.publish) } : {})
      },
      [{ apiUrl, token: process.env.INSTALLER_TOKEN ?? "dev-installer", secrets: yield* secretsProvider() }],
      { wellFile }
    )
  }
  if (command === "issuer" && values.tenants && values.to) {
    const { accounts } = yield* accountsOf(values.tenants)
    const issuer = yield* Config.String("MCP_OIDC_ISSUER")
    const config = yield* issuerConfig({ accounts, issuer, root })
    const to = values.to
    yield* Effect.tryPromise(() => writeFile(to, JSON.stringify(config), { mode: 0o600 }))
    return yield* say(`${config.staticClients.length} clients of the token issuer`)
  }
  if (!id) return yield* say(USAGE)
  switch (command) {
    case "add": {
      const draft = values.registry ? yield* draftFromRegistry(values.registry, id) : template(id)
      yield* Effect.tryPromise(async () => {
        await mkdir(join(root, id), { recursive: true })
        await writeFile(join(root, id, "entry.json"), `${JSON.stringify(draft, undefined, 2)}\n`, { flag: "wx" })
      })
      return yield* say(`drafted mcp-catalog/${id}/entry.json: pin the image, then add manifest.json`)
    }
    case "install": {
      const secretNames = Object.fromEntries(values.secret.map((s) => s.split("=", 2) as [string, string]))
      const loaded = yield* loadInstalledEntry(root, id)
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
      const loaded = yield* loadEntry(root, id)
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
