import { requireSecret, secretsProvider, staticSecrets } from "@agent-platform/arc-config"
import {
  CLOSED_NETWORK,
  confinementOf,
  type Connection,
  containerName,
  dockerCli,
  inspectServer,
  OPEN_NETWORK,
  requireClosed,
  runArgs
} from "@agent-platform/arc-mcp"
import { Effect, Redacted, Schedule, type Scope } from "effect"
import { exportJWK, generateKeyPair, SignJWT } from "jose"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { type AddressInfo, createServer } from "node:net"
import { AuthorError, messageOf, refuse } from "./errors"
import type { ToolEntry } from "./tool-folder"

// A place to try a tool that is like the one it will run in: its image, started with the installer's own arguments, on a
// network with no way out, beside an issuer of tokens. Everything here is made for one check and removed after it, also
// when the check is interrupted. Only `docker` is needed: calls go in through `docker exec`, so nothing is published on
// the machine, and it works the same from inside a container and with a Docker elsewhere.

const NODE_IMAGE = "node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e"
const READY_SECONDS = 30

/** The issuer: two documents, which are all a server needs to check a token. The private key never leaves this process. */
const ISSUER = "http://issuer:8080/dex"
const SERVE = `require("node:http").createServer((q, r) => {
  const found = JSON.parse(process.env.DOCUMENTS)[q.url]
  r.writeHead(found ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(found ?? {}))
}).listen(8080)`
/** Passes one connection on, from its own input and output. */
const PASS = `const [host, port] = process.argv.slice(1)
const s = require("node:net").connect(Number(port), host)
s.on("error", () => process.exit(1)).on("close", () => process.exit(0))
process.stdin.pipe(s).pipe(process.stdout)`

const dockerFailed = Effect.mapError((e: { readonly reason: string }) =>
  new AuthorError({ reason: `Docker: ${e.reason}` })
)
const docker = (args: readonly string[], env?: Record<string, string>) =>
  dockerCli({ step: "docker", args, ...(env ? { env } : {}) }).pipe(dockerFailed)
/** Makes something of Docker's that is removed when the check ends, whether or not all of it was made. */
const made = (args: readonly string[], remove: readonly string[], env?: Record<string, string>) =>
  Effect.acquireRelease(
    docker(args, env).pipe(Effect.onError(() => Effect.ignore(docker(remove)))),
    () => Effect.ignore(docker(remove))
  )

/** Builds the folder's image, and gives the end of what the build said when it fails. */
export const buildImage = (folder: string, id: string) => {
  const image = `agent-platform-tool-${id}:check`
  return Effect.callback<string, AuthorError>((resume, signal) => {
    const said: string[] = []
    const child = spawn("docker", ["build", "--progress=plain", "-t", image, folder], { signal })
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d: Buffer) => said.push(d.toString()))
    child.on("error", (e) => resume(refuse(`Docker is needed for this, and it could not be started: ${messageOf(e)}`)))
    child.on("close", (code) => {
      const end = said.join("").trim().split("\n").slice(-25).join("\n  ")
      resume(code === 0 ? Effect.succeed(image) : refuse(`the image could not be built:\n  ${end}`))
    })
  })
}

/** Fetches an image that is named by its digest from its registry. */
export const fetchImage = (image: string) =>
  dockerCli({ step: "docker", args: ["pull", "--quiet", image] }).pipe(
    Effect.as(image),
    Effect.mapError((e) => new AuthorError({ reason: `cannot fetch ${image}: ${e.reason}` }))
  )

export interface Claims {
  readonly issuer?: string
  readonly audience?: string
  /** Seconds from now, negative for one that has run out. */
  readonly expires?: number
}

const tokens = Effect.promise(async () => {
  const [ours, strangers] = await Promise.all([generateKeyPair("RS256"), generateKeyPair("RS256")])
  const jwk = { ...await exportJWK(ours.publicKey), kid: "check", alg: "RS256", use: "sig" }
  const sign = (audience: string) => (claims: Claims = {}, key: "ours" | "a stranger's" = "ours") => {
    const now = Math.floor(Date.now() / 1000)
    return new SignJWT({}).setProtectedHeader({ alg: "RS256", kid: "check" })
      .setIssuer(claims.issuer ?? ISSUER).setAudience(claims.audience ?? audience).setSubject(audience)
      .setIssuedAt(now - 3600).setExpirationTime(now + (claims.expires ?? 3600))
      .sign((key === "ours" ? ours : strangers).privateKey)
  }
  return { jwk, sign }
})

/** This process's own address for a server on the closed network. */
const doorTo = (through: string, host: string, port: number) =>
  Effect.map(
    Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const door = createServer((from) => {
          const child = spawn("docker", ["exec", "-i", through, "node", "-e", PASS, host, String(port)], {
            stdio: ["pipe", "pipe", "ignore"]
          })
          const end = () => {
            from.destroy()
            child.kill()
          }
          for (const s of [from, child.stdin, child.stdout, child]) s.on("error", end)
          from.on("close", end)
          child.on("close", end)
          from.pipe(child.stdin)
          child.stdout.pipe(from)
        })
        door.listen(0, "127.0.0.1", () => resume(Effect.succeed(door)))
      }),
      (door) => Effect.sync(() => door.close())
    ),
    (door) => `127.0.0.1:${(door.address() as AddressInfo).port}`
  )

/** The secrets the entry names, from where the installer would read them. */
const secretsOf = (entry: ToolEntry) =>
  Effect.gen(function*() {
    const secrets = yield* secretsProvider()
    const env: Record<string, string> = {}
    for (const [variable, { defaultName }] of Object.entries(entry.secrets)) {
      env[variable] = Redacted.value(yield* requireSecret(secrets, defaultName))
    }
    return env
  }).pipe(Effect.mapError((e) => new AuthorError({ reason: `a secret of entry.json is missing: ${messageOf(e)}` })))

export interface Bench {
  readonly url: string
  readonly connection: Connection
  readonly secrets: ReturnType<typeof staticSecrets>
  readonly token: (claims?: Claims, key?: "ours" | "a stranger's") => Promise<string>
  /** How long it took to answer, from its start. */
  readonly readyMs: number
  /** How often it has stopped and been started again. */
  readonly stops: Effect.Effect<number, AuthorError>
  /** Waits until it answers again after a stop. */
  readonly back: Effect.Effect<void, AuthorError>
  /** Every line the server wrote. */
  readonly logs: Effect.Effect<readonly string[]>
}

const TOKEN = "check-token"
const NOT_YET = "not yet" as const
const lastOf = (lines: readonly string[]) => lines.slice(-15).join("\n  ") || "nothing"

export const startBench = (entry: ToolEntry, image: string): Effect.Effect<Bench, AuthorError, Scope.Scope> =>
  Effect.gen(function*() {
    const env = yield* secretsOf(entry)
    const id = `author-${entry.id}-${randomBytes(4).toString("hex")}`
    const [closed, open, issuer, name] = [`${id}-closed`, `${id}-open`, `${id}-issuer`, `${id}-tool`]
    const { network } = confinementOf({ ...entry, image })

    yield* made(["network", "create", ...CLOSED_NETWORK, closed], ["network", "rm", closed])
    yield* requireClosed(closed).pipe(dockerFailed)
    if (network === "open") yield* made(["network", "create", ...OPEN_NETWORK, open], ["network", "rm", open])

    const { jwk, sign } = yield* tokens
    const at = new URL(ISSUER)
    const documents = {
      [`${at.pathname}/.well-known/openid-configuration`]: {
        issuer: ISSUER,
        jwks_uri: `${ISSUER}/keys`,
        token_endpoint: `${ISSUER}/token`,
        id_token_signing_alg_values_supported: ["RS256"]
      },
      [`${at.pathname}/keys`]: { keys: [jwk] }
    }
    yield* made(
      [
        ...["run", "-d", "--init", "--name", issuer, "--network", closed, "--network-alias", at.hostname],
        ...["--user", "65532:65532", "--cap-drop", "ALL", "--read-only", "-e", "DOCUMENTS"],
        ...[NODE_IMAGE, "node", "-e", SERVE]
      ],
      ["rm", "-f", issuer],
      { DOCUMENTS: JSON.stringify(documents) }
    )

    // The audience is the name a tenant's installation has, whatever this container is called.
    const audience = containerName(entry.id, "check")
    const host = yield* doorTo(issuer, name, entry.port)
    const variables = { ...entry.env, ...env, MCP_OIDC_ISSUER: ISSUER, MCP_OIDC_AUDIENCE: audience }
    const args = runArgs({
      entry: { ...entry, image },
      name,
      image,
      hash: "check",
      host,
      variables: Object.keys(variables),
      networks: { closed, open, platform: closed }
    })
    const started = Date.now()
    yield* made(args, ["rm", "-f", name], variables)

    const token = sign(audience)
    const secrets = staticSecrets({ [TOKEN]: [yield* Effect.promise(() => token())] })
    const url = `http://${host}/mcp`
    const connection: Connection = { transport: "http", url, tokenSecret: TOKEN }
    // One that is down right now is about to be started again, and is counted already.
    const stops = Effect.map(
      docker(["inspect", name, "--format", "{{.RestartCount}} {{.State.Running}}"]),
      (said) => Number(said.split(" ")[0]) + (said.endsWith("true") ? 0 : 1)
    )

    const logs = output(name)
    const answers = inspectServer(entry.id, connection, secrets).pipe(Effect.asVoid, Effect.mapError(() => NOT_YET))
    /** Asked again and again until it answers. */
    const patiently = (asked: Effect.Effect<void, AuthorError | typeof NOT_YET>) =>
      asked.pipe(
        Effect.retry({ while: (e) => e === NOT_YET, schedule: Schedule.spaced("200 millis") }),
        Effect.timeoutOrElse({ duration: `${READY_SECONDS} seconds`, orElse: () => Effect.fail(NOT_YET) }),
        Effect.catch((e) =>
          e === NOT_YET
            ? Effect.flatMap(logs, (all) =>
              refuse(
                `the server did not answer a caller with a good token within ${READY_SECONDS} s, on port ${entry.port} at /mcp. `
                  + `The last it wrote:\n  ${lastOf(all)}`
              ))
            : Effect.fail(e)
        )
      )
    // One that stops while it starts will stop again, so it is not waited for.
    yield* patiently(Effect.gen(function*() {
      if ((yield* stops) > 0) {
        return yield* refuse(`the server does not stay up. The last it wrote:\n  ${lastOf(yield* logs)}`)
      }
      yield* answers
    }))
    return { url, connection, secrets, token, readyMs: Date.now() - started, stops, back: patiently(answers), logs }
  })

/** The lines a container wrote, to both of its outputs, in the order it wrote them. */
const output = (name: string) =>
  Effect.callback<readonly string[]>((resume) => {
    const child = spawn("docker", ["logs", "--timestamps", name])
    // Apart, as a chunk may end in the middle of a line.
    const outputs = [child.stdout, child.stderr].map((stream) => {
      const chunks: Buffer[] = []
      stream.on("data", (d: Buffer) => chunks.push(d))
      return chunks
    })
    child.on("error", () => resume(Effect.succeed([])))
    child.on("close", () =>
      resume(Effect.succeed(
        outputs.flatMap((chunks) => Buffer.concat(chunks).toString().split("\n")).filter((l) => l !== "").sort().map((
          l
        ) => l.slice(l.indexOf(" ") + 1))
      )))
  })
