import { readFile } from "node:fs/promises"
import { type AddressInfo, connect, createServer, type Socket } from "node:net"
import { fileURLToPath } from "node:url"
import { GenericContainer, Network, type StartedTestContainer, Wait } from "testcontainers"

// Real services for tests, one container each, on ports Docker picks. A test starts what it needs and stops it; if the
// test process dies, Testcontainers' reaper removes what is left. Needs Docker. Images are the ones the Compose
// stand-ins use, so a test and a developer's machine run the same server.

/** A catalog with one MCP server entry, `fake-kb`, for tests: the repository's own `mcp-catalog/` ships only a hosted one, with nothing to install. */
export const testCatalogRoot = new URL("../catalog", import.meta.url).pathname

/** Two agent packs for tests: `parcel-desk` brings all it uses, `parcel-audit` requires one thing of every kind. */
export const testPacksRoot = new URL("../packs", import.meta.url).pathname

const POSTGRES_IMAGE = "pgvector/pgvector:pg16"
const TEMPORAL_IMAGE = "temporalio/temporal:1.10.2"
const PASSWORD = "platform"

const address = (container: StartedTestContainer, port: number) =>
  `${container.getHost()}:${container.getMappedPort(port)}`

export const startPostgres = async () => {
  const container = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({ POSTGRES_USER: "platform", POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "platform" })
    // Many tests, each with a database and a pool of its own: more than the default of 100 connections.
    .withCommand(["postgres", "-c", "max_connections=400", "-c", "fsync=off"])
    .withExposedPorts(5432)
    // Said twice: once by the server that sets the database up, once by the one that stays.
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start()
  const at = address(container, 5432)
  /** The connection string of a database of this server, as a given role. */
  const url = (database = "platform", user = "platform", password = PASSWORD) =>
    `postgres://${user}:${password}@${at}/${database}`
  /** Runs a script with psql inside the server, for seeds that use psql's own commands. */
  const psql = async (script: string, env: Record<string, string> = {}, database = "platform") => {
    await container.copyContentToContainer([{ content: script, target: "/tmp/script.sql" }])
    const run = await container.exec(
      ["psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "platform", "-d", database, "-f", "/tmp/script.sql"],
      { env }
    )
    if (run.exitCode !== 0) throw new Error(`psql failed: ${run.output}`)
  }
  let made = 0
  /** A new empty database, so tests that share the server do not see each other's rows. */
  const database = async () => {
    const name = `test_${++made}`
    await psql(`CREATE DATABASE ${name}`)
    return url(name)
  }
  return { url, database, psql, stop: async () => void await container.stop() }
}
export type Postgres = Awaited<ReturnType<typeof startPostgres>>

/** A Temporal dev server with the `default` namespace, as `temporal server start-dev` runs on a developer's machine. */
export const startTemporal = async ({ namespaces = [] }: { namespaces?: readonly string[] } = {}) => {
  const container = await new GenericContainer(TEMPORAL_IMAGE)
    .withCommand([
      ...["server", "start-dev", "--ip", "0.0.0.0", "--headless"],
      ...namespaces.flatMap((n) => ["--namespace", n])
    ])
    .withExposedPorts(7233)
    .withWaitStrategy(Wait.forLogMessage(/Server:\s+\S+:7233/))
    .start()
  return { address: address(container, 7233), stop: async () => void await container.stop() }
}
export type Temporal = Awaited<ReturnType<typeof startTemporal>>

const DEX_IMAGE = "ghcr.io/dexidp/dex:v2.46.1@sha256:65b72ca0f4b0bf6d4ada84ec21da8851782563404ac7b8f926923d27ceced9ab"

/**
 * A Dex identity provider. Its issuer is the address it is reached at, which is only known once Docker has picked the
 * port: so the container waits for its settings, and `config` writes them for that issuer (to listen on 0.0.0.0:5556).
 */
export const startDex = async (config: (issuer: string) => string) => {
  const container = await new GenericContainer(DEX_IMAGE)
    .withEntrypoint(["sh", "-c"])
    .withCommand(["echo waiting; while [ ! -f /tmp/dex.ready ]; do sleep 0.1; done; exec dex serve /tmp/dex.yaml"])
    .withExposedPorts(5556)
    .withWaitStrategy(Wait.forLogMessage(/waiting/))
    .start()
  const issuer = `http://${address(container, 5556)}/dex`
  await container.copyContentToContainer([{ content: config(issuer), target: "/tmp/dex.yaml" }])
  // A second file, so the server never reads settings that are still being written.
  await container.exec(["touch", "/tmp/dex.ready"])
  for (let attempt = 0;; attempt++) {
    const up = await fetch(`${issuer}/.well-known/openid-configuration`).then((r) => r.ok, () => false)
    if (up) break
    if (attempt === 300) throw new Error("Dex did not start")
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return { issuer, stop: async () => void await container.stop() }
}

/** A catalog with the servers the team trip scenario reads and writes: `trip-directory`. */
export const tripCatalogRoot = new URL("../catalog-trip", import.meta.url).pathname

/** As in the `fake-kb` entry: Google MCP Toolbox for Databases, pinned by digest. */
const TOOLBOX_IMAGE =
  "us-central1-docker.pkg.dev/database-toolbox/toolbox/toolbox:1.20.0@sha256:f7d821a46ebe5ea5b06c03c1fbb73ea4ad74ec7e8d77d9b9fdd91a84cd752a9f"

/**
 * A container's port as this machine's own loopback address: what a hosted catalog entry may give without TLS, also
 * where the tests reach containers by another name (a devcontainer). `cut` makes it stop answering.
 */
const onLoopback = async (container: StartedTestContainer, port: number) => {
  let down = false
  const open = new Set<Socket>()
  const server = createServer((from) => {
    if (down) return void from.destroy()
    const to = connect(container.getMappedPort(port), container.getHost())
    for (const socket of [from, to]) {
      open.add(socket)
      socket.on("error", () => socket.destroy())
      socket.on("close", () => open.delete(socket))
    }
    from.pipe(to).pipe(from)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const drop = () => open.forEach((socket) => socket.destroy())
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    cut: (now: boolean) => {
      down = now
      if (now) drop()
    },
    close: async () => {
      drop()
      await new Promise((resolve) => server.close(resolve))
    }
  }
}

/** The MCP reference time server, built from `time-server/`: it speaks stdio, so a proxy serves it over HTTP. */
export const startTimeServer = async () => {
  const folder = fileURLToPath(new URL("../time-server", import.meta.url))
  const image = await GenericContainer.fromDockerfile(folder).build("arc-time-server:test", { deleteOnExit: false })
  const server = await image
    .withExposedPorts(5000)
    // Asked for through this machine's loopback address, which the proxy allows.
    .withWaitStrategy(Wait.forLogMessage(/Uvicorn running/))
    .start()
  const near = await onLoopback(server, 5000)
  return {
    url: `${near.url}/mcp`,
    cut: near.cut,
    stop: async () => {
      await near.close()
      await server.stop()
    }
  }
}

/**
 * The traveller directory as a real third-party MCP server: the Toolbox over its own seeded Postgres, with the tools
 * of `catalog-trip/trip-directory/tools.yaml`. `rows` reads the register back, to check what a test made.
 */
export const startTripDirectory = async () => {
  const folder = `${tripCatalogRoot}/trip-directory`
  const [seed, tools] = await Promise.all([
    readFile(`${folder}/seed.sql`, "utf8"),
    readFile(`${folder}/tools.yaml`, "utf8")
  ])
  const network = await new Network().start()
  const db = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({ POSTGRES_USER: "platform", POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "company" })
    .withNetwork(network)
    .withNetworkAliases("company-db")
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start()
  const psql = async (args: string[]) => {
    const run = await db.exec(["psql", "-q", "-v", "ON_ERROR_STOP=1", "-U", "platform", "-d", "company", ...args])
    if (run.exitCode !== 0) throw new Error(`psql failed: ${run.output}`)
    return run.output
  }
  await db.copyContentToContainer([{ content: seed, target: "/tmp/seed.sql" }])
  await psql(["-f", "/tmp/seed.sql"])
  const toolbox = await new GenericContainer(TOOLBOX_IMAGE)
    .withNetwork(network)
    .withEnvironment({ DB_HOST: "company-db", DB_NAME: "company", DB_PASSWORD: "trip-desk" })
    .withCopyContentToContainer([{ content: tools, target: "/etc/toolbox/tools.yaml" }])
    .withCommand([
      "--config",
      "/etc/toolbox/tools.yaml",
      "--address",
      "0.0.0.0",
      "--port",
      "5000",
      "--allowed-hosts",
      "*"
    ])
    .withExposedPorts(5000)
    // The image has no shell, so the port is asked from outside.
    .withWaitStrategy(Wait.forHttp("/", 5000).forStatusCodeMatching(() => true))
    .start()
  const near = await onLoopback(toolbox, 5000)
  return {
    url: `${near.url}/mcp`,
    cut: near.cut,
    /** One line per registered trip, `traveller|flight|price`, in order of name. */
    trips: async () =>
      (await psql(["-t", "-A", "-c", "SELECT traveller, flight_id, price FROM trips ORDER BY traveller"]))
        .split("\n").map((l) => l.trim()).filter(Boolean),
    stop: async () => {
      await near.close()
      await toolbox.stop()
      await db.stop()
      await network.stop()
    }
  }
}
