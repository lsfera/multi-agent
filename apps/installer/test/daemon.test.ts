import { staticSecrets } from "@agent-platform/arc-config"
import {
  catalogRoot,
  clientCredentials,
  clientOf,
  connectionFor,
  containerName,
  dockerCli,
  inspectServer,
  loadEntry,
  uninstall
} from "@agent-platform/arc-mcp"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  type Grant,
  poolQueryable,
  PostgresStore,
  storePool,
  tenantId
} from "@agent-platform/control-api"
import { readGrants } from "@agent-platform/control-api/testing"
import {
  startClosedNetwork,
  startDex,
  startPostgres,
  startProbeImage,
  startTemporal,
  testCatalogRoot
} from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber, ManagedRuntime, Schedule } from "effect"
import { TestClock } from "effect/testing"
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { accountsOf } from "../src/accounts"
import { type DaemonOptions, installerFor, serve as serveDaemon, tryAgainMs } from "../src/daemon"
import { issuerConfig } from "../src/issuer"

// The real control API on a real Postgres, over HTTP, and the real Docker of this machine: the installer is run as it
// runs in a deployment, and what it reported is read back from the API's own store.
const [postgres, temporal, probe, closed, folder] = await Promise.all([
  startPostgres(),
  startTemporal(),
  startProbeImage(),
  startClosedNetwork(),
  mkdtemp(join(tmpdir(), "installer-"))
])
const pool = storePool(await postgres.database())
const store = new PostgresStore(poolQueryable(pool))
const TENANTS = Array.from({ length: 20 }, (_, n) => `acme${n}`)
const tokenOf = (tenant: string) => `token-of-${tenant}`
const devAuth = new DevAuthenticator("test-secret", demoUsers)
const app = createApp({
  store,
  auth: devAuth,
  devAuth,
  controller: await createTemporalController(temporal.address),
  ingestToken: "ingest",
  installerTokens: Object.fromEntries(TENANTS.map((t) => [t, tokenOf(t)])),
  scopes: {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: Object.fromEntries(TENANTS.map((t) => [t, { teams: [], secrets: ["kb-reader"] }]))
  }
})
const catalog = join(folder, "catalog")
const SERVER = "probe-kept"
let server: ReturnType<typeof serve>
let apiUrl = ""
let hash = ""

const docker = (...args: string[]) => Effect.runPromise(dockerCli({ step: "test", args }))
const secrets = staticSecrets({ "kb-reader": ["pw"] })

beforeAll(async () => {
  await Effect.runPromise(store.ensureSchema())
  apiUrl = await new Promise<string>((resolve) => {
    server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(`http://127.0.0.1:${info.port}`)
    )
  })
  // A server with nothing around it: what its tools look like is asked of one started by hand.
  const asked = "probe-asked-by-installer"
  await docker("run", "-d", "--name", asked, "--network", closed.name, probe.image)
  try {
    const url = `${await closed.near(asked, 8000)}/mcp`
    const { tools } = await Effect.runPromise(
      inspectServer("probe", { transport: "http", url }, secrets).pipe(
        Effect.retry({ times: 40, schedule: Schedule.spaced("250 millis") })
      )
    )
    const rights = tools.find((t) => t.name === "rights")!
    await cp(testCatalogRoot, catalog, { recursive: true })
    await mkdir(join(catalog, SERVER))
    await writeFile(
      join(catalog, SERVER, "entry.json"),
      JSON.stringify({
        ...{ id: SERVER, title: "Probe", publisher: "test", description: "d", license: "none", version: "1.0.0" },
        ...{
          source: { kind: "manual" },
          assessment: [],
          image: probe.image,
          port: 8000,
          args: [],
          env: {},
          secrets: {}
        }
      })
    )
    await writeFile(
      join(catalog, SERVER, "manifest.json"),
      JSON.stringify({
        server: { id: SERVER, name: "probe", version: "1.0.0" },
        tools: [{
          ...{ name: `${SERVER}.rights`, remoteName: "rights", inputSchemaDigest: rights.inputSchemaDigest },
          ...{ description: "d", sideEffect: "read", classification: "public", capability: "probe", parameters: {} },
          result: { kind: "rows", key: "rows", fields: { user: { type: "number" } } }
        }]
      })
    )
  } finally {
    await docker("rm", "-f", asked)
  }
  hash = (await Effect.runPromise(loadEntry(catalog, SERVER))).hash
}, 180_000)

afterAll(async () => {
  await Promise.all([...urls.keys()].map((t) => Effect.runPromise(uninstall(SERVER, t))))
  server?.close()
  await pool.end()
  await Promise.all([postgres.stop(), temporal.stop(), closed.stop(), probe.stop()])
  await rm(folder, { recursive: true, force: true })
}, 60_000)

const now = "2026-12-18T10:00:00.000Z"
const grant = (tenant: string, over: Partial<Grant>) =>
  Effect.runPromise(store.putGrant({
    tenant: tenantId(tenant),
    serverId: "fake-kb",
    entryHash: "x",
    tools: ["kb.search"],
    reason: "r",
    grantedBy: "carol",
    grantedAt: now,
    desired: "installed",
    revision: 3,
    phase: "pending",
    steps: [],
    updatedAt: now,
    ...over
  }))
const seen = async (tenant: string) => (await Effect.runPromise(readGrants(store))).find((g) => g.tenant === tenant)

const urls = new Map<string, string>()
const options = (over: Partial<DaemonOptions> = {}): DaemonOptions => ({
  host: "host-a",
  owner: `test-${folder}`,
  root: catalog,
  networks: { closed: closed.name, open: "no-open", platform: "no-platform" },
  database: { container: "db", user: "platform" },
  urlOf: (g) => urls.get(g.tenant),
  ...over
})
/** One tenant per test, so what one leaves in the API is not seen by the next. */
let made = 0
const aTenant = () => `acme${++made}`
const installer = (tenant: string, over: Partial<DaemonOptions> = {}) =>
  installerFor(options(over), { tenant, apiUrl, token: tokenOf(tenant), secrets })
/** The container of a tenant's server: its id and how it is, or nothing. */
const container = (tenant: string, id = SERVER) =>
  docker("ps", "-a", "--filter", `name=^/${containerName(id, tenant)}$`, "--format", "{{.ID}} {{.State}}")
/** A tenant that is granted the probe, which this process can reach once it is there. */
const withProbe = async (over: Partial<Grant> = {}) => {
  const tenant = aTenant()
  urls.set(tenant, `${await closed.near(containerName(SERVER, tenant), 8000)}/mcp`)
  const again = (more: Partial<Grant> = {}) =>
    grant(tenant, { serverId: SERVER, entryHash: hash, tools: [`${SERVER}.rights`], revision: 1, ...over, ...more })
  await again()
  return { tenant, again }
}

describe("the installer", () => {
  const round = async (tenant: string, over: Partial<Grant>) => {
    await grant(tenant, over)
    await Effect.runPromise(installer(tenant).round)
    return seen(tenant)
  }

  it("installs nothing when its catalog is not what was granted", async () => {
    const tenant = aTenant()
    const g = await round(tenant, { entryHash: "sha256:something-else" })
    expect(g).toMatchObject({ phase: "failed", revision: 3, hosts: [{ host: "host-a", phase: "failed" }] })
    expect(g!.detail).toMatch(/differs/)
    expect(await container(tenant, "fake-kb")).toBe("")
  })

  it("fails the grant when no secret is bound", async () => {
    const tenant = aTenant()
    const g = await round(tenant, { entryHash: (await Effect.runPromise(loadEntry(catalog, "fake-kb"))).hash })
    expect(g!.phase).toBe("failed")
    expect(g!.detail).toMatch(/no secret is bound/)
    expect(await container(tenant, "fake-kb")).toBe("")
  })

  it("says that a removed server is gone when it has none, and the grant goes", async () => {
    expect(await round(aTenant(), { desired: "removed" })).toBeUndefined()
  })

  it("tries one that failed again: soon at first, then ever later, and at once when it is granted anew", async () => {
    expect([1, 2, 3, 4, 5, 6, 60].map((n) => tryAgainMs(n) / 1000)).toEqual([15, 30, 60, 120, 240, 300, 300])
    const clock = ManagedRuntime.make(TestClock.layer())
    const tenant = aTenant()
    const { round, say } = installer(tenant)
    const notYet = { serverId: SERVER, entryHash: "sha256:not-yet", revision: 1 }
    await grant(tenant, notYet)
    const attempts = async () => {
      const rows = await pool.query("SELECT heard_at FROM tool_hosts WHERE tenant = $1", [tenant])
      return String(rows.rows[0]?.heard_at?.toISOString())
    }
    /** Whether a round tries, so long after the last: when nothing is done, there is no news to say. */
    const triesAfter = async (ms: number) => {
      await clock.runPromise(TestClock.adjust(ms))
      await clock.runPromise(say) // what is said again only because time went by
      const before = await attempts()
      await clock.runPromise(round)
      return (await attempts()) !== before
    }
    expect(await triesAfter(0)).toBe(true)
    expect((await seen(tenant))?.phase).toBe("failed")
    expect(await triesAfter(0)).toBe(false)
    expect(await triesAfter(tryAgainMs(1) - 1)).toBe(false)
    expect(await triesAfter(1)).toBe(true)
    expect(await triesAfter(tryAgainMs(2) - 1)).toBe(false)
    expect(await triesAfter(1)).toBe(true)

    // Another decision, and one with the old number after the first was taken back.
    await grant(tenant, { ...notYet, revision: 2 })
    expect(await triesAfter(0)).toBe(true)
    await Effect.runPromise(store.deleteGrant({ tenant: tenantId(tenant), serverId: SERVER, revision: 2 }))
    await clock.runPromise(round)
    await grant(tenant, { ...notYet, revision: 2 })
    expect(await triesAfter(0)).toBe(true)
    await clock.dispose()
  })

  it("keeps a server installed, whatever happens to its container, until it is removed", async () => {
    const { again, tenant } = await withProbe()
    const { round } = installer(tenant)
    await Effect.runPromise(round)
    expect(await seen(tenant)).toMatchObject({
      ...{ phase: "ready", healthy: true, url: urls.get(tenant) },
      steps: ["image ready, by its pinned digest", "server started", "server matches the manifest"]
    })
    const [first] = (await container(tenant)).split(" ")

    // There as granted: left alone, by an installer that has just started too.
    await Effect.runPromise(installer(tenant).round)
    expect(await container(tenant)).toBe(`${first} running`)
    expect(await seen(tenant)).toMatchObject({ phase: "ready", healthy: true, url: urls.get(tenant) })

    // Stopped, or taken away by hand: there again.
    await docker("stop", "-t", "0", containerName(SERVER, tenant))
    await Effect.runPromise(round)
    const [second, state] = (await container(tenant)).split(" ")
    expect([second === first, state]).toEqual([false, "running"])
    await docker("rm", "-f", containerName(SERVER, tenant))
    await Effect.runPromise(round)
    expect(await container(tenant)).toMatch(/ running$/)

    // Granted anew: made anew, with the secrets as they are bound now.
    const before = await container(tenant)
    await again({ revision: 2 })
    expect((await seen(tenant))?.phase).toBe("pending")
    await Effect.runPromise(round)
    expect(await container(tenant)).not.toBe(before)
    expect(await seen(tenant)).toMatchObject({ phase: "ready", revision: 2 })

    await again({ revision: 3, desired: "removed" })
    await Effect.runPromise(round)
    expect(await container(tenant)).toBe("")
    expect(await seen(tenant)).toBeUndefined()
  }, 60_000)

  it("removes one whose grant is gone, and leaves alone what another installer has", async () => {
    const { tenant } = await withProbe()
    await Effect.runPromise(installer(tenant).round)
    await Effect.runPromise(store.deleteGrant({ tenant: tenantId(tenant), serverId: SERVER, revision: 1 }))

    const other = installer(tenant, { owner: "another-installer" })
    await Effect.runPromise(other.round)
    expect(await container(tenant)).toMatch(/ running$/)
    await grant(tenant, { serverId: SERVER, entryHash: hash, revision: 2 })
    await Effect.runPromise(other.round)
    expect((await seen(tenant))?.detail).toMatch(/installed by another installer/)
    await Effect.runPromise(store.deleteGrant({ tenant: tenantId(tenant), serverId: SERVER, revision: 2 }))

    await Effect.runPromise(installer(tenant).round)
    expect(await container(tenant)).toBe("")
  }, 60_000)

  it("refuses what a worker machine has not: the platform's network, and a database to set up", async () => {
    const tenant = aTenant()
    const fakeKb = await Effect.runPromise(loadEntry(catalog, "fake-kb"))
    await Effect.runPromise(store.putBinding({
      ...{ tenant: tenantId(tenant), level: "tenant", scopeId: "", slot: "mcp.fake-kb.password", secret: "kb-reader" },
      ...{ allowOverride: false, setBy: "carol", setAt: now }
    }))
    await grant(tenant, { entryHash: fakeKb.hash })
    // As a worker machine's own secrets have it: the client it asks the issuer with.
    const own = { closed: closed.name, open: "no-open" }
    const { round } = installerFor(options({ networks: own, database: undefined }), {
      ...{ tenant, apiUrl, token: tokenOf(tenant) },
      secrets: staticSecrets({ "kb-reader": ["pw"], [containerName("fake-kb", tenant)]: ["s"] })
    })
    const settings = ConfigProvider.fromEnv({ env: { MCP_OIDC_ISSUER: "http://issuer.invalid/dex" } })
    await Effect.runPromise(Effect.provide(round, ConfigProvider.layer(settings)))
    expect((await seen(tenant))?.detail).toMatch(/sets up a database, and this installer has none/)
  })
})

describe("the installer of a worker machine", () => {
  /** As release.sh puts them on a machine: a folder for each tenant, with its settings and its secrets. */
  const folderOf = async (tenants: Record<string, { env?: string; installer?: string }>) => {
    const at = await mkdtemp(join(folder, "tenants-"))
    for (const [tenant, { env = "CONTROL_API_URL=http://api", installer }] of Object.entries(tenants)) {
      await mkdir(join(at, tenant, "secrets"), { recursive: true })
      await writeFile(join(at, tenant, "env"), `SECRETS_PROVIDER=file\nSECRETS_DIR=/settings/secrets\n${env}`)
      await writeFile(join(at, tenant, "secrets", "kb"), `of ${tenant}`)
      if (installer) await writeFile(join(at, tenant, "secrets", "installer"), `${installer}\n`)
    }
    return at
  }

  it("works for each tenant with that tenant's credential and secrets", async () => {
    const at = await folderOf({ acme1: { installer: "one" }, acme2: { installer: "two" }, acme3: {} })
    const { accounts, tenants } = await Effect.runPromise(accountsOf(at))
    expect(tenants).toEqual(["acme1", "acme2", "acme3"])
    expect(accounts.map((a) => [a.tenant, a.apiUrl, a.token])).toEqual([
      ["acme1", "http://api", "one"],
      ["acme2", "http://api", "two"]
    ])
    expect(await Promise.all(accounts.map((a) => Effect.runPromise(a.secrets.get("kb"))))).toMatchObject([
      [expect.anything()],
      [expect.anything()]
    ])
    const nowhere = await folderOf({ acme1: { env: "", installer: "one" } })
    await expect(Effect.runPromise(accountsOf(nowhere))).rejects.toThrow("acme1 has no CONTROL_API_URL")
  })

  it("has a token issuer that knows its tenants' clients, by secrets that a worker makes for itself", async () => {
    const { accounts } = await Effect.runPromise(
      accountsOf(await folderOf({ acme1: { installer: "one" }, acme2: { installer: "two" }, acme3: {} }))
    )
    const settings = (issuer: string) =>
      ConfigProvider.layer(
        ConfigProvider.fromEnv({ env: { MCP_OIDC_ISSUER: issuer, MCP_OIDC_CLIENT_KEY: "installer" } })
      )
    let made: Effect.Success<ReturnType<typeof issuerConfig>> | undefined
    const dex = await startDex(async (issuer) => {
      made = await Effect.runPromise(
        issuerConfig({ accounts, issuer, root: catalogRoot }).pipe(Effect.provide(settings(issuer)))
      )
      // The port is the container's, and the address is where the test finds it.
      return JSON.stringify({ ...made, web: { http: "0.0.0.0:5556" } })
    })
    try {
      expect(made?.staticClients.map((c) => c.id)).toEqual(["mcp-due-date-acme1", "mcp-due-date-acme2"])
      expect(made?.web.http).toBe(`0.0.0.0:${new URL(dex.issuer).port}`)
      const loaded = await Effect.runPromise(loadEntry(catalogRoot, "due-date"))
      /** What a worker of the tenant does, with a secret of its own. */
      const token = (tenant: string, secret: string) =>
        connectionFor(loaded, tenant).pipe(
          Effect.flatMap((c) => clientOf(staticSecrets({ installer: [secret] }), c.oauth!)),
          Effect.flatMap((c) => Effect.promise(() => clientCredentials(c).token())),
          Effect.provide(settings(dex.issuer)),
          Effect.runPromise
        )
      const claims = JSON.parse(Buffer.from((await token("acme1", "one")).split(".")[1]!, "base64url").toString())
      expect(claims.aud).toBe("mcp-due-date-acme1")
      await expect(token("acme2", "one")).rejects.toThrow("token issuer returned 401")
    } finally {
      await dex.stop()
    }
  })

  it("installs for its tenants side by side, says so, and clears up after one it works for no more", async () => {
    const [left, stays] = await Promise.all([withProbe(), withProbe()])
    await Effect.runPromise(installer(left.tenant).round)
    expect(await container(left.tenant)).toMatch(/ running$/)

    const wellFile = join(folder, "well")
    const account = { tenant: stays.tenant, apiUrl, token: tokenOf(stays.tenant), secrets }
    const working = Effect.runFork(serveDaemon(options(), [account], { tenants: [stays.tenant], wellFile }))
    try {
      await expect.poll(() => container(left.tenant), { timeout: 20_000 }).toBe("")
      await expect.poll(async () => (await seen(stays.tenant))?.phase, { timeout: 30_000 }).toBe("ready")
      await expect.poll(() => readFile(wellFile, "utf8").catch(() => undefined), { timeout: 20_000 }).toBe("")
    } finally {
      await Effect.runPromise(Fiber.interrupt(working))
    }
  }, 90_000)
})
