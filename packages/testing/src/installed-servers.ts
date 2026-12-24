import { execFile } from "node:child_process"
import { randomBytes, randomInt } from "node:crypto"
import dns from "node:dns"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from "testcontainers"
import { DEX_IMAGE, POSTGRES_IMAGE } from "./images"
import { onLoopback } from "./loopback"
import { soon } from "./soon"

// What the installer needs around it, for real: a registry to take images from, a network that is closed, and one like
// the platform's own with a database and a token issuer on it. Whoever installs a server in a test removes it.

const REGISTRY_IMAGE = "registry:3.1.5@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586"
const SOCAT_IMAGE = "alpine/socat:1.8.1.3@sha256:9377a8c05fe81402d2f68885eb417d485c02c1456b9ca6b8b60ce09064252908"

const docker = async (...args: string[]) => (await promisify(execFile)("docker", args)).stdout.trim()

/** Containers that only pass connections on, so that this process reaches what is on a network it is not on. */
const relay = async (host: string, port: number, network: { closed: string } | { open: StartedNetwork }) => {
  const made = new GenericContainer(SOCAT_IMAGE)
    .withCommand([`TCP-LISTEN:${port},fork,reuseaddr`, `TCP:${host}:${port}`])
    .withExposedPorts(port)
    .withWaitStrategy(Wait.forListeningPorts())
  const container = await ("open" in network ? made.withNetwork(network.open) : made).start()
  // A closed network publishes no port, so there the relay is on Docker's usual one too. Only there: of two networks
  // with a way out, Docker picks the one answers leave by from their names, and may pick the wrong one.
  if ("closed" in network) await docker("network", "connect", network.closed, container.getId())
  const near = await onLoopback(container, port)
  return {
    url: near.url,
    stop: async () => {
      await near.close()
      await container.stop()
    }
  }
}

/** A registry to push images to and take them from, by digest, as the installer does. What was pushed goes with it. */
export const startRegistry = async () => {
  const registry = await new GenericContainer(REGISTRY_IMAGE).withExposedPorts(5000).start()
  const pushed: string[] = []
  // Docker itself does the pushing and pulling, on the machine it runs on: there, the port is on `localhost`.
  const address = `localhost:${registry.getMappedPort(5000)}`
  return {
    address,
    /** Pushes an image of this machine under a name, and gives what to pull it by. */
    push: async (image: string, name: string) => {
      const repository = `${address}/${name}`
      await docker("tag", image, `${repository}:test`)
      const said = await docker("push", `${repository}:test`)
      const digest = /sha256:[a-f0-9]{64}/.exec(said)?.[0]
      if (digest === undefined) throw new Error(`the registry gave no digest: ${said}`)
      await docker("rmi", `${repository}:test`)
      pushed.push(`${repository}@${digest}`)
      return `${repository}@${digest}`
    },
    stop: async () => {
      await Promise.all(pushed.map((image) => docker("rmi", "-f", image).catch(() => "")))
      await soon(() => registry.stop())
    }
  }
}

/** The image of `probe-server/`, a server that says what it can do from inside, as pulled from a registry by digest. */
export const startProbeImage = async () => {
  const folder = fileURLToPath(new URL("../probe-server", import.meta.url))
  const [registry] = await Promise.all([
    startRegistry(),
    GenericContainer.fromDockerfile(folder).build("arc-probe-server:test", { deleteOnExit: false })
  ])
  return { image: await registry.push("arc-probe-server:test", "probe"), stop: registry.stop }
}

/** A Docker network with no way out and no address of the machine on it, as Compose makes `mcp`. */
export const startClosedNetwork = async (settings: readonly string[] = [
  "--internal",
  "-o",
  "com.docker.network.bridge.gateway_mode_ipv4=isolated"
]) => {
  const name = `test-closed-${randomBytes(4).toString("hex")}`
  await docker("network", "create", ...settings, name)
  const relays: Array<{ stop: () => Promise<void> }> = []
  return {
    name,
    /** The address from here of a server that is, or will be, on this network under that name. */
    near: async (host: string, port: number) => {
      const made = await relay(host, port, { closed: name })
      relays.push(made)
      return made.url
    },
    stop: async () => {
      await Promise.all(relays.map((r) => r.stop()))
      await docker("network", "rm", name)
    }
  }
}

const bare = (container: StartedTestContainer) => container.getName().replace(/^\//, "")

/**
 * A network like the platform's own: `postgres` with the platform's user, and `dex-mcp`, an issuer of tokens for the
 * clients given (id to secret). The issuer has one address for everyone, as a token names it: this process is told what
 * the name `dex-mcp` means, until `stop`.
 */
export const startPlatformNetwork = async (config: (issuer: string, port: number) => string) => {
  const network = await new Network().start()
  // The same port inside and outside, so the address is the same too.
  const port = randomInt(20_000, 30_000)
  const issuer = `http://dex-mcp:${port}/dex`
  const [postgres, dex] = await Promise.all([
    new GenericContainer(POSTGRES_IMAGE)
      .withEnvironment({ POSTGRES_USER: "platform", POSTGRES_PASSWORD: "platform", POSTGRES_DB: "platform" })
      .withNetwork(network)
      .withNetworkAliases("postgres")
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
      .start(),
    new GenericContainer(DEX_IMAGE)
      .withNetwork(network)
      .withNetworkAliases("dex-mcp")
      .withCopyContentToContainer([{ content: config(issuer, port), target: "/tmp/dex.yaml" }])
      .withCommand(["dex", "serve", "/tmp/dex.yaml"])
      .withExposedPorts({ container: port, host: port })
      .withWaitStrategy(Wait.forListeningPorts())
      .start()
  ])
  const relays: Array<{ stop: () => Promise<void> }> = []
  const { lookup } = dns
  const known = (host: string, ...rest: unknown[]) =>
    (lookup as (...args: unknown[]) => void)(host === "dex-mcp" ? dex.getHost() : host, ...rest)
  Object.assign(dns, { lookup: known })
  return {
    name: network.getName(),
    issuer,
    /** Puts the issuer on another network too, as Compose does with the closed one. Stop this before that network. */
    issuerOn: (other: string) => docker("network", "connect", "--alias", "dex-mcp", other, dex.getId()),
    postgres: {
      container: bare(postgres),
      /** Its address on the network, and the port it is published at on the machine. */
      address: postgres.getIpAddress(network.getName()),
      published: postgres.getMappedPort(5432)
    },
    near: async (host: string, at: number) => {
      const made = await relay(host, at, { open: network })
      relays.push(made)
      return made.url
    },
    stop: async () => {
      Object.assign(dns, { lookup })
      await Promise.all([postgres, dex, ...relays].map((c) => c.stop()))
      await network.stop()
    }
  }
}
