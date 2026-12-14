import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers"

// Real services for tests, one container each, on ports Docker picks. A test starts what it needs and stops it; if the
// test process dies, Testcontainers' reaper removes what is left. Needs Docker. Images are the ones the Compose
// stand-ins use, so a test and a developer's machine run the same server.

/** A catalog with one MCP server entry, `fake-kb`, for tests: the repository's own `mcp-catalog/` ships none. */
export const testCatalogRoot = new URL("../catalog", import.meta.url).pathname

const POSTGRES_IMAGE = "pgvector/pgvector:pg16"
const TEMPORAL_IMAGE = "temporalio/temporal:1.10.2"
const PASSWORD = "platform"

const address = (container: StartedTestContainer, port: number) =>
  `${container.getHost()}:${container.getMappedPort(port)}`

export const startPostgres = async () => {
  const container = await new GenericContainer(POSTGRES_IMAGE)
    .withEnvironment({ POSTGRES_USER: "platform", POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: "platform" })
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
export const startTemporal = async () => {
  const container = await new GenericContainer(TEMPORAL_IMAGE)
    .withCommand(["server", "start-dev", "--ip", "0.0.0.0", "--headless"])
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
