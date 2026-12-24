import { execFile } from "node:child_process"
import { createSign, generateKeyPairSync } from "node:crypto"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { GenericContainer, Wait } from "testcontainers"
import { onLoopback } from "./loopback"
import { soon } from "./soon"

// A Temporal server that checks who calls, over TLS: what a deployment with several tenants runs. The development server
// (`startTemporal`) accepts everything from anyone, so it cannot show that one tenant's credential stops at its own runs.

const IMAGE = "temporalio/server:1.32.3@sha256:58396de462cc6bba5fc9590412ca1a1e7a112f2a1ae048b1db93b0ca5d8aa3a3"

/** A certificate for `localhost` and the authority that signed it, made with the `openssl` of this machine. */
const certificate = async () => {
  const dir = await mkdtemp(join(tmpdir(), "temporal-tls-"))
  const openssl = (...args: string[]) => promisify(execFile)("openssl", args, { cwd: dir })
  const key = (name: string) => ["-newkey", "rsa:2048", "-nodes", "-keyout", `${name}.key`]
  try {
    await openssl("req", "-x509", ...key("ca"), "-out", "ca.pem", "-days", "2", "-subj", "/CN=test authority")
    await openssl("req", "-new", ...key("server"), "-out", "server.csr", "-subj", "/CN=temporal")
    // Not the authority's own certificate: a client may refuse one that says it is an authority.
    await writeFile(join(dir, "ext"), "basicConstraints=CA:FALSE\nsubjectAltName=DNS:localhost\n")
    await openssl(
      ...["x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial"],
      ...["-out", "server.pem", "-days", "2", "-extfile", "ext"]
    )
    const [ca, cert, serverKey] = await Promise.all(
      ["ca.pem", "server.pem", "server.key"].map((f) => readFile(join(dir, f), "utf8"))
    ) as [string, string, string]
    return { ca, cert, key: serverKey }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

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
