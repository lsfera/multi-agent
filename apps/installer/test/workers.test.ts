import { staticSecrets } from "@agent-platform/arc-config"
import { dockerCli } from "@agent-platform/arc-mcp"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  poolQueryable,
  PostgresStore,
  runId,
  storePool,
  tenantId
} from "@agent-platform/control-api"
import { POSTGRES_IMAGE, startPostgres, startTemporal } from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { workerFor, workerName } from "../src/workers"

// The real control API, Postgres and Temporal, and the real Docker of this machine. The worker is a container under the
// name that Compose gives a tenant's: what a real one does when it is stopped and started is tried by the installation's
// test (deploy/hosts/one-machine-test.mjs).

const TENANTS = Array.from({ length: 6 }, () => `t${randomBytes(4).toString("hex")}`)
const [postgres, temporal] = await Promise.all([startPostgres(), startTemporal()])
const pool = storePool(await postgres.database())
const store = new PostgresStore(poolQueryable(pool))
const controller = await createTemporalController(temporal.address)
const app = createApp({
  store,
  auth: new DevAuthenticator("test-secret", demoUsers),
  controller,
  ingestToken: "ingest",
  installerTokens: Object.fromEntries(TENANTS.map((t) => [t, `token-of-${t}`])),
  scopes: {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: Object.fromEntries(TENANTS.map((t) => [t, { teams: [], secrets: [] }]))
  }
})

let api: ReturnType<typeof serve>
let apiUrl = ""
/** What the workers say of themselves, by tenant: a real one says it where the installer of its machine can ask it. */
const settled = new Map<string, boolean>()
const health = createServer((req, res) => {
  const says = settled.get(req.url!.slice(1))
  res.statusCode = says === undefined ? 500 : 200
  res.end(JSON.stringify(says === undefined ? {} : { settled: says }))
})
beforeAll(async () => {
  await Effect.runPromise(store.ensureSchema())
  await new Promise<void>((resolve) => health.listen(0, "127.0.0.1", resolve))
  apiUrl = await new Promise<string>((resolve) => {
    api = serve(
      { fetch: app.fetch, port: 0, hostname: "127.0.0.1" },
      (info: AddressInfo) => resolve(`http://127.0.0.1:${info.port}`)
    )
  })
}, 60_000)

const docker = (...args: string[]) => Effect.runPromise(dockerCli({ step: "test", args }))
afterAll(async () => {
  await Promise.all(TENANTS.map((t) => docker("rm", "-f", workerName(t)).catch(() => undefined)))
  api?.close()
  health.close()
  await pool.end()
  await Promise.all([postgres.stop(), temporal.stop()])
}, 60_000)

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const QUIET_MS = 1_500
/** What is told apart by the time that passed is given this much. */
const quiet = () => pause(QUIET_MS + 300)

/** A tenant with a worker on this machine, and the installer that looks after it. */
let made = 0
const setup = async () => {
  const tenant = TENANTS[made++]!
  settled.set(tenant, true)
  await docker(...["run", "-d", "--init", "--name", workerName(tenant), "--entrypoint", "sleep"], POSTGRES_IMAGE, "600")
  const looksAfter = (quietMs = QUIET_MS) =>
    workerFor(
      { quietMs, healthUrl: (t) => `http://127.0.0.1:${(health.address() as AddressInfo).port}/${t}` },
      { tenant, apiUrl, token: `token-of-${tenant}`, secrets: staticSecrets({}) }
    )
  const { round } = looksAfter()
  const once = () => Effect.runPromise(round)
  const isUp = async () => (await docker("inspect", "-f", "{{.State.Running}}", workerName(tenant))) === "true"
  /** Until it was looked after so often that it is up, or is not. */
  const becomes = async (up: boolean) => {
    for (let i = 0; i < 60 && (await isUp()) !== up; i++) {
      await once()
      await pause(250)
    }
    expect(await isUp()).toBe(up)
  }
  const run = (id: string, status: "running" | "waiting_approval") =>
    Effect.runPromise(store.upsertRun({
      ...{ id: runId(`run-${tenant}-${id}`), agentId: "a", tenant: tenantId(tenant), requester: "bob", status },
      ...{ startedAt: new Date().toISOString(), summary: {} }
    }))
  return { tenant, once, isUp, becomes, run, looksAfter }
}
type Setup = Awaited<ReturnType<typeof setup>>
const asleep = async (t: Setup) => {
  await t.once()
  await quiet()
  await t.once()
  expect(await t.isUp()).toBe(false)
}

describe("a tenant's worker on a machine", () => {
  it("stops after some quiet time, and is started by a run", async () => {
    const t = await setup()
    await t.run("one", "running")
    await t.once()
    await quiet()
    await t.once()
    expect(await t.isUp()).toBe(true) // it is at work
    await t.run("one", "waiting_approval")
    await t.once()
    expect(await t.isUp()).toBe(true) // not at once
    await quiet()
    expect(await Effect.runPromise(t.looksAfter().round)).toBe(10_000) // another that has just started waits as long
    expect(await t.isUp()).toBe(true)
    await t.once()
    expect(await t.isUp()).toBe(false)

    await quiet()
    await t.once()
    expect(await t.isUp()).toBe(false) // nothing to do, still
    await t.run("two", "running")
    await t.becomes(true)
  }, 60_000)

  it("is started by what only Temporal knows, as a schedule's run", async () => {
    const t = await setup()
    await asleep(t)
    const input = { agentId: "a", tenant: tenantId(t.tenant), requester: "schedule", input: {} }
    await Effect.runPromise(controller.start(runId(`run-${t.tenant}-nightly`), input))
    await t.becomes(true)
  }, 60_000)

  it(
    "is started by a change of what it reads, and by an installer that does not know whether there was one",
    async () => {
      const t = await setup()
      await asleep(t)
      await quiet()
      await t.once()
      expect(await t.isUp()).toBe(false)
      await Effect.runPromise(store.putBinding({
        ...{ tenant: tenantId(t.tenant), level: "tenant", scopeId: "", slot: "mcp.kb.password", secret: "kb" },
        ...{ allowOverride: false, setBy: "carol", setAt: new Date().toISOString() }
      }))
      await t.becomes(true) // within 10 s, as often as it asks for this

      await quiet()
      await t.becomes(false)
      const { round } = t.looksAfter()
      await Effect.runPromise(round)
      expect(await t.isUp()).toBe(false) // one that ended just now is left for release.sh to replace
      await pause(3_000)
      await Effect.runPromise(round)
      expect(await t.isUp()).toBe(true)
    },
    60_000
  )

  it("goes on while it has something left to try, or does not say", async () => {
    const t = await setup()
    settled.set(t.tenant, false)
    await t.once()
    await quiet()
    await t.once()
    expect(await t.isUp()).toBe(true)
    settled.delete(t.tenant)
    await t.once()
    expect(await t.isUp()).toBe(true)
    settled.set(t.tenant, true)
    await t.once()
    expect(await t.isUp()).toBe(false)
  }, 60_000)

  it("is left as it is while the API does not answer, and where there is none", async () => {
    const t = await setup()
    const away = workerFor(
      { quietMs: 0 },
      { ...{ tenant: t.tenant, apiUrl: "http://127.0.0.1:1", token: "x", secrets: staticSecrets({}) } }
    )
    expect((await Effect.runPromise(Effect.flip(away.round)))._tag).toBe("ApiFailed")
    expect(await t.isUp()).toBe(true)
    await docker("rm", "-f", workerName(t.tenant))
    await t.once()
    await t.once()
    expect(await docker("ps", "-aq", "--filter", `name=^/${workerName(t.tenant)}$`)).toBe("")
  }, 60_000)
})
