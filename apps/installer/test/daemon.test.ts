import { staticSecrets } from "@agent-platform/arc-config"
import { dockerCli, loadEntry } from "@agent-platform/arc-mcp"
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
import { startPostgres, startTemporal, testCatalogRoot } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Effect } from "effect"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { tick } from "../src/daemon"

// The real control API on a real Postgres, over HTTP, and the real Docker of this machine: the installer is run as it
// runs in a deployment, and what it reported is read back from the API's own store.
const postgres = await startPostgres()
const temporal = await startTemporal()
const pool = storePool(await postgres.database())
const store = new PostgresStore(poolQueryable(pool))
const devAuth = new DevAuthenticator("test-secret", demoUsers)
const app = createApp({
  store,
  auth: devAuth,
  devAuth,
  controller: await createTemporalController(temporal.address),
  ingestToken: "ingest",
  installerToken: "installer-token"
})
let server: ReturnType<typeof serve>
let apiUrl = ""
beforeAll(async () => {
  await Effect.runPromise(store.ensureSchema())
  apiUrl = await new Promise<string>((resolve) => {
    server = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(`http://127.0.0.1:${info.port}`)
    )
  })
})
afterAll(async () => {
  server?.close()
  await pool.end()
  await postgres.stop()
  await temporal.stop()
})

const now = "2026-12-18T10:00:00.000Z"
const grantOf = (tenant: string, over: Partial<Grant>): Grant => ({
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
})

/** One tenant per test, so what one leaves in the API is not seen by the next. */
let made = 0
const run = async (over: Partial<Grant>, secrets = { "kb-reader": ["pw"] }) => {
  const tenant = `acme${++made}`
  await Effect.runPromise(store.putGrant(grantOf(tenant, over)))
  await Effect.runPromise(tick({
    apiUrl,
    token: "installer-token",
    root: testCatalogRoot,
    secrets: staticSecrets(secrets),
    networks: { closed: "no-closed", open: "no-open", platform: "no-platform" },
    database: { container: "db", user: "platform" }
  }))
  const grant = (await Effect.runPromise(store.listGrants())).find((g) => g.tenant === tenant)
  return { tenant, grant }
}
const container = (tenant: string) =>
  Effect.runPromise(dockerCli({
    step: "test",
    args: ["ps", "-a", "--filter", `name=^/mcp-fake-kb-${tenant}$`, "--format", "{{.Names}}"]
  }))

describe("the installer daemon", () => {
  it("installs nothing when its catalog is not what was granted", async () => {
    const { tenant, grant } = await run({ entryHash: "sha256:something-else" })
    expect(grant).toMatchObject({ phase: "failed", revision: 3 })
    expect(grant!.detail).toMatch(/differs/)
    expect(await container(tenant)).toBe("")
  })

  it("fails the grant when no secret is bound", async () => {
    const { hash } = await Effect.runPromise(loadEntry(testCatalogRoot, "fake-kb"))
    const { tenant, grant } = await run({ entryHash: hash })
    expect(grant!.phase).toBe("failed")
    expect(grant!.detail).toMatch(/no secret is bound/)
    expect(await container(tenant)).toBe("")
  })

  it("removes what is to be removed and says so", async () => {
    const { grant } = await run({ entryHash: "x", desired: "removed" })
    expect(grant).toBeUndefined() // the API drops a grant once the installer says it removed what it installed
  })

  it("leaves a failed grant alone until the administrator grants again", async () => {
    const { grant } = await run({ entryHash: "x", phase: "failed", detail: "earlier" })
    expect(grant).toMatchObject({ phase: "failed", detail: "earlier", updatedAt: now })
  })
})
