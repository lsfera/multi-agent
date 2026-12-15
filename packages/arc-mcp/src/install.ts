import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import { Config, Data, Effect, Redacted, Schedule, Schema } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mcpCatalog, McpSetupError } from "./catalog"
import type { InstalledLoadedEntry, LoadedEntry } from "./entry"
import { type Connection, Slug } from "./manifest"
import { clientCredentials } from "./oauth"

// Installs a reviewed catalog entry with Docker: one container per tenant on the platform's network, no published port.
// Secrets reach containers as environment variables passed through from this process, never on a command line or disk.

const LABEL = "agent-platform.mcp"

export class InstallError
  extends Data.TaggedError("InstallError")<{ readonly step: string; readonly reason: string; readonly cause?: unknown }>
{
  override get message() {
    return `${this.step}: ${this.reason}`
  }
}

export interface Command {
  step: string
  args: ReadonlyArray<string>
  env?: Record<string, string>
  stdin?: string
}
/** Runs `docker`. Tests replace it. */
export type Docker = (command: Command) => Effect.Effect<string, InstallError>

export const dockerCli: Docker = ({ step, args, env, stdin }) =>
  Effect.callback<string, InstallError>((resume, signal) => {
    const child = execFile(
      "docker",
      [...args],
      { env: { ...process.env, ...env }, signal, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) => {
        // The last lines of stderr are for the operator running the install.
        const tail = stderr.trim().split("\n").slice(-3).join(" ")
        resume(
          error
            ? Effect.fail(new InstallError({ step, reason: tail || "docker failed" }))
            : Effect.succeed(stdout.trim())
        )
      }
    )
    child.stdin?.end(stdin)
  })

export const containerName = (id: string, tenant: string) => `mcp-${id}-${tenant}`

/** By default the server is reachable only by name on the platform network; a published port is loopback only. */
export const hostFor = (loaded: InstalledLoadedEntry, tenant: string, publish?: number) =>
  publish ? `localhost:${publish}` : `${containerName(loaded.entry.id, tenant)}:${loaded.entry.port}`

/**
 * How to reach a tenant's installation. An entry that wants OIDC cannot be reached without an issuer. Its client is
 * named after the container, so each installation has its own audience and refuses another tenant's tokens.
 * A hosted server is reached at the address its reviewed entry gives, never another; its key is the secret NAME bound
 * to its slot for the tenant (`keySecret`), read from the SecretStore on connecting.
 */
export const connectionFor = (
  loaded: LoadedEntry,
  tenant: string,
  at: { url?: string | undefined; publish?: number | undefined; keySecret?: string | undefined } = {}
) =>
  Effect.gen(function*() {
    if (loaded.kind === "hosted") {
      const { url, key } = loaded.entry.hosted
      if (!key) return { transport: "http", url } satisfies Connection
      if (!at.keySecret) {
        return yield* Effect.fail(
          new McpSetupError({ server: loaded.entry.id, reason: `no secret is bound to ${key.slot}` })
        )
      }
      return { transport: "http", url, tokenSecret: at.keySecret } satisfies Connection
    }
    const url = at.url ?? `http://${hostFor(loaded, tenant, at.publish)}/mcp`
    if (!loaded.entry.auth) return { transport: "http", url } satisfies Connection
    const server = loaded.entry.id
    const issuer = yield* Config.String("MCP_OIDC_ISSUER").pipe(
      Effect.mapError(() => new McpSetupError({ server, reason: "MCP_OIDC_ISSUER is not set" }))
    )
    const client = containerName(server, tenant)
    return {
      transport: "http",
      url,
      oauth: { issuer, clientId: client, clientSecret: client }
    } satisfies Connection
  })

export interface InstallOptions {
  loaded: InstalledLoadedEntry
  tenant: string
  /** Secret name per slot. A slot not given uses the entry's default name. */
  secretNames?: Record<string, string>
  secrets: SecretStore
  network: string
  /** Container that runs psql for the seed, and its superuser. */
  database: { container: string; user: string }
  docker?: Docker
  /** Publish the server on 127.0.0.1 at this port, for callers that are not on the platform network. */
  publish?: number
  onStep?: (step: string) => Effect.Effect<void>
}

const resolveSecrets = (o: InstallOptions) =>
  Effect.gen(function*() {
    const bySlot = new Map<string, string>()
    const env: Record<string, string> = {}
    for (const [variable, secret] of Object.entries(o.loaded.entry.secrets)) {
      const name = o.secretNames?.[secret.slot] ?? secret.defaultName
      const value = yield* requireSecret(o.secrets, name).pipe(
        Effect.mapError((e) => new InstallError({ step: "secrets", reason: e.message }))
      )
      env[variable] = Redacted.value(value)
      bySlot.set(secret.slot, Redacted.value(value))
    }
    return { env, bySlot }
  })

/** A container of ours with this name, or nothing. Another program's container is never touched. */
const existing = (docker: Docker, name: string) =>
  Effect.gen(function*() {
    const found = yield* docker({
      step: "inspect",
      args: ["ps", "-a", "--filter", `name=^/${name}$`, "--format", `{{.Names}}|{{.Label "${LABEL}"}}`]
    })
    if (!found) return false
    if (found.endsWith("|")) {
      return yield* Effect.fail(
        new InstallError({ step: "inspect", reason: `container ${name} exists and was not installed by the catalog` })
      )
    }
    return true
  })

/** Asks for a token with this installation's client, which needs the issuer up and the client known to it. */
const checkIssuer = (client: { issuer: string; clientId: string; clientSecret: string }) =>
  Effect.tryPromise({
    try: () => clientCredentials(client).token(),
    catch: (e) =>
      new InstallError({
        step: "token issuer",
        reason: `no token for ${client.clientId} from ${client.issuer}: ${e instanceof Error ? e.message : "failed"}`
      })
  })

const tenantName = (tenant: string) =>
  Schema.decodeUnknownEffect(Slug)(tenant).pipe(
    Effect.mapError(() => new InstallError({ step: "tenant", reason: "not a usable tenant name" }))
  )

export const uninstall = (id: string, tenant: string, docker: Docker = dockerCli) =>
  Effect.gen(function*() {
    const name = containerName(id, yield* tenantName(tenant))
    if (!(yield* existing(docker, name))) return false
    yield* docker({ step: "remove", args: ["rm", "-f", name] })
    return true
  })

export const install = (o: InstallOptions) =>
  Effect.gen(function*() {
    const { entry, manifest, config, seed, hash } = o.loaded
    const docker = o.docker ?? dockerCli
    const step = (name: string) => o.onStep?.(name) ?? Effect.void
    const tenant = yield* tenantName(o.tenant)
    const name = containerName(entry.id, tenant)

    // Everything that can be checked is checked before anything changes.
    const connection = yield* connectionFor(o.loaded, tenant, { publish: o.publish }).pipe(
      Effect.mapError((e) => new InstallError({ step: "auth", reason: e.message }))
    )
    const authEnv: Record<string, string> = {}
    let clientSecret = ""
    if (connection.oauth) {
      clientSecret = yield* requireSecret(o.secrets, connection.oauth.clientSecret).pipe(
        Effect.map(Redacted.value),
        Effect.mapError((e) => new InstallError({ step: "secrets", reason: e.message }))
      )
      authEnv.MCP_OIDC_ISSUER = connection.oauth.issuer
      authEnv.MCP_OIDC_AUDIENCE = connection.oauth.clientId
    }
    const secrets = yield* resolveSecrets(o)
    const replacing = yield* existing(docker, name)
    // Otherwise the server fails to start, or refuses us, and all that shows is that it cannot be reached.
    if (connection.oauth) yield* checkIssuer({ ...connection.oauth, clientSecret })

    if (entry.seed && seed) {
      const env: Record<string, string> = {}
      for (const [variable, slot] of Object.entries(entry.seed.variables)) {
        const value = secrets.bySlot.get(slot)
        if (value === undefined) {
          return yield* Effect.fail(new InstallError({ step: "seed", reason: `no secret for slot ${slot}` }))
        }
        env[variable] = value
      }
      yield* docker({
        step: "seed",
        args: [
          "exec",
          "-i",
          ...Object.keys(env).flatMap((v) => ["-e", v]),
          o.database.container,
          "psql",
          "-q",
          "-U",
          o.database.user,
          "-f",
          "-",
          "postgres"
        ],
        env,
        stdin: seed
      })
      yield* step("database seeded")
    }

    const image = `mcp-${entry.id}:${hash.slice(7, 19)}`
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => mkdtemp(join(tmpdir(), "mcp-catalog-")),
        catch: (cause) => new InstallError({ step: "build", reason: "cannot make a build directory", cause })
      }),
      (dir) =>
        Effect.gen(function*() {
          yield* Effect.tryPromise({
            try: async () => {
              await writeFile(join(dir, entry.config.file), config)
              await writeFile(
                join(dir, "Dockerfile"),
                `FROM ${entry.image}\nCOPY ${entry.config.file} ${entry.config.path}\n`
              )
            },
            catch: () => new InstallError({ step: "build", reason: "cannot write the build context" })
          })
          yield* docker({ step: "build", args: ["build", "-q", "-t", image, dir] })
        }),
      (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {}))
    )
    yield* step("image built from the pinned digest")

    if (replacing) yield* docker({ step: "remove", args: ["rm", "-f", name] })
    const env = { ...entry.env, ...secrets.env, ...authEnv }
    yield* docker({
      step: "start",
      args: [
        "run",
        "-d",
        "--name",
        name,
        "--network",
        o.network,
        ...(o.publish ? ["-p", `127.0.0.1:${o.publish}:${entry.port}`] : []),
        "--restart",
        "unless-stopped",
        "--label",
        `${LABEL}=${hash}`,
        ...Object.keys(env).flatMap((v) => ["-e", v]),
        image,
        ...entry.args.map((a) => a.replaceAll("{{host}}", hostFor(o.loaded, tenant, o.publish)))
      ],
      env
    })
    yield* step("server started")

    // Installed means verified: connect exactly as a worker would. A server that fails is removed.
    yield* Effect.scoped(mcpCatalog({ manifest, connections: { [tenant]: connection }, secrets: o.secrets })).pipe(
      Effect.retry({ times: 10, schedule: Schedule.spaced("500 millis") }),
      Effect.onError(() => docker({ step: "remove", args: ["rm", "-f", name] }).pipe(Effect.ignore))
    )
    yield* step("server matches the manifest")
    return { name, connection, hash }
  })
