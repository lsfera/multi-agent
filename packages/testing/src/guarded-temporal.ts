import { createSign, generateKeyPairSync } from "node:crypto"
import { readFile } from "node:fs/promises"
import { GenericContainer, Wait } from "testcontainers"
import { certificate } from "./certificate"
import { onLoopback } from "./loopback"
import { soon } from "./soon"

// A Temporal server that checks who calls, over TLS: what a deployment with several tenants runs. The development server
// (`startTemporal`) accepts everything from anyone, so it cannot show that one tenant's credential stops at its own runs.

const IMAGE = "temporalio/server:1.33.0@sha256:186e82429c2c22489a82cd1ef38f22b101d3b9e06a4e1d88b662061587182518"

/** A set of public keys, as `temporal-access key new` writes one (`jwks.json`). */
interface KeySet {
  readonly keys: readonly object[]
}

/**
 * Starts the server with the settings of `deploy/temporal/server.yaml`. It has no namespace yet: make each with a token
 * that says `temporal-system:admin`. `ca` is the authority (PEM) its certificate is checked with. `others`: keys whose
 * tokens it takes too, besides those of `token`.
 */
export const startGuardedTemporal = async (others: KeySet = { keys: [] }) => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const own = { ...publicKey.export({ format: "jwk" }), kid: "test", use: "sig", alg: "RS256" }
  const withOwn = (set: KeySet) => JSON.stringify({ keys: [own, ...set.keys] })
  const tls = await certificate()
  const settings = await readFile(new URL("../../../deploy/temporal/server.yaml", import.meta.url), "utf8")
  const files = {
    // It looks at its keys more often than a real one, so that a test need not wait a minute for a change of them.
    "server.yaml": settings.replace("refreshInterval: 1m", "refreshInterval: 1s"),
    "jwks.json": withOwn(others),
    "server.pem": tls.cert,
    "server.key": tls.key,
    "dynamic.yaml": "{}\n"
  }
  const container = await new GenericContainer(IMAGE)
    .withCopyContentToContainer(
      Object.entries(files).map(([name, content]) => ({ content, target: `/etc/temporal/access/${name}` }))
    )
    .withEntrypoint(["temporal-server"])
    .withCommand([
      ...["--config-file", "/etc/temporal/access/server.yaml", "start"],
      ...["frontend", "internal-frontend", "history", "matching", "worker"].flatMap((s) => ["--service", s])
    ])
    .withExposedPorts(7233)
    .withWaitStrategy(Wait.forListeningPorts())
    .start()
  // By a name, wherever Docker runs: over TLS a client does not take an IP address.
  const local = await onLoopback(container, 7233)

  /** A signed token, as an operator makes one: `permissions` are `<namespace>:<role>`. */
  const token = (permissions: readonly string[], seconds = 3600) => {
    const now = Math.floor(Date.now() / 1000)
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url")
    const unsigned = `${part({ alg: "RS256", kid: "test", typ: "JWT" })}.${
      part({ sub: "test", permissions, iat: now, exp: now + seconds })
    }`
    return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(privateKey, "base64url")}`
  }
  return {
    address: `localhost:${local.port}`,
    ca: tls.ca,
    /** Its certificate and key, for `localhost`: for a server of a test's own that `ca` vouches for too. */
    certificate: { cert: tls.cert, key: tls.key },
    token,
    /** Puts other keys in place of `others`, as an operator who replaces the server's file. It is seen in a second. */
    setKeys: (set: KeySet) =>
      container.copyContentToContainer([{ content: withOwn(set), target: "/etc/temporal/access/jwks.json" }]),
    stop: () =>
      soon(async () => {
        await local.close()
        await container.stop()
      })
  }
}
export type GuardedTemporal = Awaited<ReturnType<typeof startGuardedTemporal>>
