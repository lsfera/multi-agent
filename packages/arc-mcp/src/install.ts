import { requireSecret, SecretName, type SecretStore } from "@agent-platform/arc-config"
import { Config, Data, Effect, Redacted, Schedule, Schema } from "effect"
import { execFile } from "node:child_process"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mcpCatalog, McpSetupError } from "./catalog"
import {
  confinementOf,
  type InstalledEntry,
  type InstalledLoadedEntry,
  type LoadedEntry,
  type NetworkKind
} from "./entry"
import { type Connection, Slug } from "./manifest"
import { type ClientCredentials, clientCredentials, clientOf } from "./oauth"

// Installs a reviewed catalog entry with Docker: one container per tenant, confined (`runArgs`), on the network its entry
// names, with no published port. Secrets reach containers as environment variables passed through from this process,
// never on a command line or disk.

const LABEL = "agent-platform.mcp"
/** On what was started with the limits of `runArgs`: a server installed before they existed has it not. */
const CONFINED = "agent-platform.mcp.confined"
/** On what an installer started for a grant: who, for whom, what, and which decision it carries out. */
const FOR = {
  owner: "agent-platform.mcp.owner",
  tenant: "agent-platform.mcp.tenant",
  server: "agent-platform.mcp.server",
  revision: "agent-platform.mcp.revision"
} as const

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
/** Runs `docker`. */
export const dockerCli = ({ step, args, env, stdin }: Command): Effect.Effect<string, InstallError> =>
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

/** Where one is named, the secret of a tenant's that its clients' at the token issuer are made from. */
const clientKey = Config.String("MCP_OIDC_CLIENT_KEY").pipe(
  Config.withDefault(""),
  Effect.flatMap((name) => name === "" ? Effect.undefined : Schema.decodeUnknownEffect(SecretName)(name))
)

/**
 * How to reach a tenant's installation. An entry that wants OIDC cannot be reached without an issuer. Its client is
 * named after the container, so each installation has its own audience and refuses another tenant's tokens. So is the
 * client's secret, unless MCP_OIDC_CLIENT_KEY names one of the tenant's, from which every client's is made.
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
    const key = yield* clientKey.pipe(
      Effect.mapError(() => new McpSetupError({ server, reason: "MCP_OIDC_CLIENT_KEY is no name of a secret" }))
    )
    const clientId = containerName(server, tenant)
    return {
      transport: "http",
      url,
      oauth: key ? { issuer, clientId, clientSecret: key, made: true } : { issuer, clientId, clientSecret: clientId }
    } satisfies Connection
  })

/** The Docker networks behind each kind (`NetworkKind`). A machine that has no network of the platform's says none. */
export type Networks = Readonly<Record<Exclude<NetworkKind, "platform">, string>> & {
  readonly platform?: string | undefined
}

/** The installer that a server is installed by, and the decision it carries out (a grant's revision). */
export interface InstalledFor {
  readonly owner: string
  readonly revision: number
}

export interface InstallOptions {
  loaded: InstalledLoadedEntry
  tenant: string
  /** Secret name per slot. A slot not given uses the entry's default name. */
  secretNames?: Record<string, string>
  secrets: SecretStore
  networks: Networks
  /** Container that runs psql for the seed, and its superuser. Without one, an entry with a seed is not installed. */
  database?: { container: string; user: string } | undefined
  /** Absent: installed by hand, and no installer's to remove. */
  installedFor?: InstalledFor | undefined
  /**
   * Publish the server on 127.0.0.1 at this port, for callers that are not on its network. A closed server cannot be: it
   * would have to be on a network with a way out.
   */
  publish?: number
  /** Where this process finds the server, when that is neither its name on the network nor a published port. */
  url?: string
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

/** A container of ours with this name, or nothing. Another program's container is never touched, nor another installer's. */
const existing = (name: string, owner?: string) =>
  Effect.gen(function*() {
    const found = yield* dockerCli({
      step: "inspect",
      args: [
        ...["ps", "-a", "--filter", `name=^/${name}$`],
        ...["--format", `{{.Label "${LABEL}"}}|{{.Label "${FOR.owner}"}}`]
      ]
    })
    if (!found) return false
    const fail = (whose: string) =>
      Effect.fail(new InstallError({ step: "inspect", reason: `container ${name} exists and was ${whose}` }))
    const at = found.indexOf("|")
    const by = found.slice(at + 1)
    if (at === 0) return yield* fail("not installed by the catalog")
    if (owner !== undefined && by !== "" && by !== owner) return yield* fail(`installed by another installer (${by})`)
    return true
  })

/** A server that an installer started on this machine for a grant, whatever became of its container since. */
export interface Installed extends InstalledFor {
  readonly tenant: string
  readonly serverId: string
  /** The catalog entry it was made from. */
  readonly hash: string
  /** Its container is there to be asked. One that was stopped, or never came up, is to be made anew. */
  readonly up: boolean
}

/** What installers started here for grants. What was installed by hand is not among it. */
export const installedHere = dockerCli({
  step: "inspect",
  args: [
    ...["ps", "-a", "--filter", `label=${FOR.server}`, "--format"],
    [LABEL, FOR.owner, FOR.tenant, FOR.server, FOR.revision].map((l) => `{{.Label "${l}"}}`).join("|") + "|{{.State}}"
  ]
}).pipe(
  Effect.map((out) =>
    out.split("\n").filter((l) => l !== "").map((line): Installed => {
      const [hash = "", owner = "", tenant = "", serverId = "", revision = "", state = ""] = line.split("|")
      return {
        tenant,
        serverId,
        hash,
        owner,
        revision: Number(revision),
        up: state === "running" || state === "restarting" || state === "paused"
      }
    })
  )
)

/** Asks for a token with this installation's client, which needs the issuer up and the client known to it. */
const checkIssuer = (client: ClientCredentials) =>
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

/** `owner`: the installer that asks, which leaves alone what another one installed. */
export const uninstall = (id: string, tenant: string, owner?: string) =>
  Effect.gen(function*() {
    const name = containerName(id, yield* tenantName(tenant))
    if (!(yield* existing(name, owner))) return false
    yield* dockerCli({ step: "remove", args: ["rm", "-f", name] })
    return true
  })

/** What `docker network create` is given for a network that is closed, as `requireClosed` wants it. */
export const CLOSED_NETWORK = ["--internal", "-o", "com.docker.network.bridge.gateway_mode_ipv4=isolated"] as const
/** And for the way out of open servers: those on it cannot reach each other. */
export const OPEN_NETWORK = ["-o", "com.docker.network.bridge.enable_icc=false"] as const

/** The engine that has the isolated networks below. An older one may take the option and ignore it. */
const ISOLATED_SINCE = [1, 48] as const

const networkExists = (name: string) =>
  dockerCli({ step: "network", args: ["network", "ls", "--format", "{{.Name}}"] }).pipe(
    Effect.map((all) => all.split("\n").includes(name))
  )

/**
 * A network is what its settings make it, not what it is called. The closed one must have no way out, and no address of
 * the machine on it either: a container could otherwise reach whatever that machine publishes, the database among it.
 */
export const requireClosed = (name: string) =>
  Effect.gen(function*() {
    const fail = (reason: string) => Effect.fail(new InstallError({ step: "network", reason }))
    if (!(yield* networkExists(name))) {
      return yield* fail(`there is no Docker network ${name}: see "What a server may reach" in docs/mcp.md`)
    }
    const api = yield* dockerCli({ step: "network", args: ["version", "--format", "{{.Server.APIVersion}}"] })
    const [major = 0, minor = 0] = api.split(".").map(Number)
    if (!(major > ISOLATED_SINCE[0] || (major === ISOLATED_SINCE[0] && minor >= ISOLATED_SINCE[1]))) {
      return yield* fail("this Docker cannot keep a network closed: version 28 or later is needed")
    }
    const mode = (family: string) => `{{index .Options "com.docker.network.bridge.gateway_mode_${family}"}}`
    const said = yield* dockerCli({
      step: "network",
      args: [
        "network",
        "inspect",
        name,
        "--format",
        `{{.Internal}}|${mode("ipv4")}|{{.EnableIPv6}}|${mode("ipv6")}`
      ]
    })
    const [internal, v4, hasV6, v6] = said.split("|")
    if (internal !== "true" || v4 !== "isolated" || (hasV6 !== "false" && v6 !== "isolated")) {
      return yield* fail(`the Docker network ${name} is not closed: it must be internal, with an isolated gateway`)
    }
  })

/** The way out of open servers, made when it is missing. */
const ensureOpen = (name: string) =>
  Effect.gen(function*() {
    if (yield* networkExists(name)) return
    yield* dockerCli({
      step: "network",
      args: ["network", "create", "--label", LABEL, ...OPEN_NETWORK, name]
    }).pipe(
      // Another installer may have made it in the meantime.
      Effect.catch((e) => Effect.flatMap(networkExists(name), (made) => made ? Effect.void : Effect.fail(e)))
    )
  })

/** The networks a server joins. An open one is called over the closed one too, and has the other for its way out. */
const networksFor = (kind: NetworkKind, networks: Networks): readonly string[] =>
  kind === "open" ? [networks.closed, networks.open] : [networks[kind] ?? []].flat()

const requireNetworks = (kind: NetworkKind, networks: Networks) =>
  Effect.gen(function*() {
    if (kind === "platform") {
      if (networks.platform !== undefined) return
      return yield* Effect.fail(
        new InstallError({
          step: "network",
          reason: "there is no network of the platform on this machine: the entry's network has to be closed or open"
        })
      )
    }
    yield* requireClosed(networks.closed)
    if (kind === "open") yield* ensureOpen(networks.open)
  })

/**
 * How every installed server is started. It runs code of others, or of ours with others' packages in it, so it gets the
 * least it can work with: nothing to write to but a small `/tmp` in memory, no rights in the kernel beyond a plain
 * user's, and no more of the machine than its share.
 */
export const runArgs = (o: {
  entry: InstalledEntry
  name: string
  image: string
  hash: string
  /** What `{{host}}` stands for in the entry's arguments: the host and port the server is called by. */
  host: string
  /** The names of the variables it gets. Their values come from the environment of the `docker` command. */
  variables: readonly string[]
  networks: Networks
  publish?: number | undefined
  /** Whose it is, for an installer to find it again. */
  installed?: { readonly tenant: string; readonly by: InstalledFor } | undefined
}): string[] => {
  const { cpus, memoryMb, network } = confinementOf(o.entry)
  return [
    "run",
    "-d",
    "--name",
    o.name,
    ...networksFor(network, o.networks).flatMap((n) => ["--network", n]),
    ...(o.publish ? ["-p", `127.0.0.1:${o.publish}:${o.entry.port}`] : []),
    ...["--user", "65532:65532"],
    ...["--cap-drop", "ALL"],
    ...["--security-opt", "no-new-privileges"],
    "--read-only",
    ...["--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=16m,mode=1777"],
    // The same for both: what it may use of the swap comes on top of the memory otherwise.
    ...["--memory", `${memoryMb}m`, "--memory-swap", `${memoryMb}m`],
    ...["--cpus", String(cpus)],
    ...["--pids-limit", "128"],
    ...["--log-driver", "local", "--log-opt", "max-size=10m", "--log-opt", "max-file=2"],
    ...["--restart", "unless-stopped"],
    ...["--label", `${LABEL}=${o.hash}`, "--label", `${CONFINED}=1`],
    ...(o.installed
      ? Object.entries({
        [FOR.owner]: o.installed.by.owner,
        [FOR.tenant]: o.installed.tenant,
        [FOR.server]: o.entry.id,
        [FOR.revision]: o.installed.by.revision
      }).flatMap(([label, value]) => ["--label", `${label}=${value}`])
      : []),
    ...o.variables.flatMap((v) => ["-e", v]),
    o.image,
    ...o.entry.args.map((a) => a.replaceAll("{{host}}", o.host))
  ]
}

/** The servers running here that were installed before they were confined. Granting one again confines it. */
export const unconfined = dockerCli({
  step: "inspect",
  args: ["ps", "-a", "--filter", `label=${LABEL}`, "--format", `{{.Names}}|{{.Label "${CONFINED}"}}`]
}).pipe(Effect.map((out) => out.split("\n").filter((l) => l.endsWith("|")).map((l) => l.slice(0, -1))))

/** How long a server may take to answer. On a machine that is new, or has just begun, it starts beside all the others. */
const STARTS_WITHIN = "1 minute"

/** The image with the entry's file in it, or the image itself, fetched when this machine does not have it. */
const imageFor = ({ config, entry, hash }: InstalledLoadedEntry) => {
  if (!entry.config || config === undefined) {
    return dockerCli({ step: "image", args: ["image", "inspect", entry.image, "--format", "{{.Id}}"] }).pipe(
      Effect.catch(() => dockerCli({ step: "image", args: ["pull", "-q", entry.image] })),
      Effect.as(entry.image)
    )
  }
  const { file, path } = entry.config
  const image = `mcp-${entry.id}:${hash.slice(7, 19)}`
  return Effect.acquireUseRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(tmpdir(), "mcp-catalog-")),
      catch: (cause) => new InstallError({ step: "image", reason: "cannot make a build directory", cause })
    }),
    (dir) =>
      Effect.gen(function*() {
        yield* Effect.tryPromise({
          try: async () => {
            await writeFile(join(dir, file), config)
            // Readable to the user the server runs as, whatever this process's own files are. Not `COPY --chmod`: that
            // gives the folders it makes on the way the same mode, and nobody can enter those.
            await chmod(join(dir, file), 0o444)
            await writeFile(join(dir, "Dockerfile"), `FROM ${entry.image}\nCOPY ${file} ${path}\n`)
          },
          catch: () => new InstallError({ step: "image", reason: "cannot write the build context" })
        })
        yield* dockerCli({ step: "image", args: ["build", "-q", "-t", image, dir] })
        return image
      }),
    (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true }).catch(() => {}))
  )
}

export const install = (o: InstallOptions) =>
  Effect.gen(function*() {
    const { entry, hash, manifest, seed } = o.loaded
    const step = (name: string) => o.onStep?.(name) ?? Effect.void
    const tenant = yield* tenantName(o.tenant)
    const name = containerName(entry.id, tenant)

    // Everything that can be checked is checked before anything changes.
    const { network } = confinementOf(entry)
    if (o.publish && network === "closed") {
      return yield* Effect.fail(
        new InstallError({
          step: "network",
          reason: "a closed server cannot be published on this machine: whoever calls it has to be on its network"
        })
      )
    }
    const connection = yield* connectionFor(o.loaded, tenant, { publish: o.publish, url: o.url }).pipe(
      Effect.mapError((e) => new InstallError({ step: "auth", reason: e.message }))
    )
    const authEnv: Record<string, string> = {}
    let client: ClientCredentials | undefined
    if (connection.oauth) {
      client = yield* clientOf(o.secrets, connection.oauth).pipe(
        Effect.mapError((e) => new InstallError({ step: "secrets", reason: e.message }))
      )
      authEnv.MCP_OIDC_ISSUER = connection.oauth.issuer
      authEnv.MCP_OIDC_AUDIENCE = connection.oauth.clientId
    }
    const { database } = o
    if (entry.seed && !database) {
      return yield* Effect.fail(
        new InstallError({
          step: "seed",
          reason:
            "the entry sets up a database, and this installer has none: use a server that keeps nothing of its own"
        })
      )
    }
    const secrets = yield* resolveSecrets(o)
    const replacing = yield* existing(name, o.installedFor?.owner)
    // Otherwise the server fails to start, or refuses us, and all that shows is that it cannot be reached.
    if (client) yield* checkIssuer(client)
    yield* requireNetworks(network, o.networks)

    if (entry.seed && seed && database) {
      const env: Record<string, string> = {}
      for (const [variable, slot] of Object.entries(entry.seed.variables)) {
        const value = secrets.bySlot.get(slot)
        if (value === undefined) {
          return yield* Effect.fail(new InstallError({ step: "seed", reason: `no secret for slot ${slot}` }))
        }
        env[variable] = value
      }
      yield* dockerCli({
        step: "seed",
        args: [
          "exec",
          "-i",
          ...Object.keys(env).flatMap((v) => ["-e", v]),
          database.container,
          "psql",
          "-q",
          "-U",
          database.user,
          "-f",
          "-",
          "postgres"
        ],
        env,
        stdin: seed
      })
      yield* step("database seeded")
    }

    const image = yield* imageFor(o.loaded)
    yield* step("image ready, by its pinned digest")

    if (replacing) yield* dockerCli({ step: "remove", args: ["rm", "-f", name] })
    const env = { ...entry.env, ...secrets.env, ...authEnv }
    yield* dockerCli({
      step: "start",
      args: runArgs({
        entry,
        name,
        image,
        hash,
        host: new URL(connection.url).host,
        variables: Object.keys(env),
        networks: o.networks,
        publish: o.publish,
        ...(o.installedFor ? { installed: { tenant, by: o.installedFor } } : {})
      }),
      env
    }).pipe(
      // A container that could not be started is left behind by Docker, and would be in the way of the next try.
      Effect.onError(() => dockerCli({ step: "remove", args: ["rm", "-f", name] }).pipe(Effect.ignore))
    )
    yield* step("server started")

    // Installed means verified: connect exactly as a worker would. A server that fails is removed: at once when what it
    // offers is not what was reviewed, and after a while when it does not answer.
    yield* Effect.scoped(mcpCatalog({ manifest, connections: { [tenant]: connection }, secrets: o.secrets })).pipe(
      Effect.retry({
        while: (e) => e.unanswered === true,
        schedule: Schedule.spaced("500 millis").pipe(Schedule.upTo({ duration: STARTS_WITHIN }))
      }),
      Effect.onError(() => dockerCli({ step: "remove", args: ["rm", "-f", name] }).pipe(Effect.ignore))
    )
    yield* step("server matches the manifest")
    return { name, connection, hash }
  })
