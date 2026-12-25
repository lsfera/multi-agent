// A tool of our own, from its source to an agent's run: `tools/due-date` is built and pushed to a registry, `pnpm author
// pin-tool` puts it into a catalog, a tenant admin grants it, the installer's own code starts it on a closed network, and
// the generic worker calls it with a token of a real Dex. The control API is on a real Postgres and the worker on a real
// Temporal server. Only the model is scripted. Needs Docker.
import { staticSecrets } from "@agent-platform/arc-config"
import { install, loadInstalledEntry, uninstall } from "@agent-platform/arc-mcp"
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  loadPluginCatalog,
  poolQueryable,
  PostgresStore,
  type RunDetail,
  tenantId
} from "@agent-platform/control-api"
import {
  startClosedNetwork,
  startPlatformNetwork,
  startPostgres,
  startRegistry,
  startTemporal
} from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { ConfigProvider, Effect, Fiber } from "effect"
import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { program } from "../src/program"

const TASK_QUEUE = "tool-test"
const TOOL = "due-date"
/** Its own, as the container is named after it: a machine may have the tool installed for a tenant of the samples. */
const TENANT = `tool-test-${randomBytes(3).toString("hex")}`
/** The installation's client at the issuer, and the audience its server takes. */
const CLIENT = `mcp-${TOOL}-${TENANT}`
const CLIENT_SECRET = `SECRET_${CLIENT.toUpperCase().replaceAll("-", "_")}`
const root = new URL("../../../", import.meta.url).pathname
const run = async (command: string, ...args: string[]) =>
  (await promisify(execFile)(command, args, { cwd: root })).stdout.trim()

const clerk = {
  id: "payment-clerk",
  name: "Payment clerk",
  description: "Says when an invoice must be paid",
  riskTier: "standard",
  instructions: "Work out the day the invoice must be paid with your tool, and never by yourself.",
  tools: [`${TOOL}.payment_due`],
  output: { answer: { type: "string", description: "The day, and why it is that one" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}

/** A model that hands the invoice to its tool, and answers with what it was told. */
const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const user = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1]!.content
    const told = /kind="tool_result" step="1">(.*?)<\/untrusted_data>/.exec(user)?.[1]
    const invoice = JSON.parse(/kind="task_input">(.*?)<\/untrusted_data>/.exec(user)![1]!)
    const { due, moved } = told ? JSON.parse(told).rows[0] : { due: "", moved: "" }
    const [name, args] = told
      ? ["finish_run", { answer: `Pay by ${due}: ${moved}` }]
      : [`${TOOL}__payment_due`, invoice]
    response.setHeader("content-type", "application/json")
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: { content: "", tool_calls: [{ function: { name, arguments: JSON.stringify(args) } }] }
      }],
      usage: { prompt_tokens: 11, completion_tokens: 3 }
    }))
  })
})

const users = demoUsers.filter((u) => u.tenant === "acme").map((u) => ({ ...u, tenant: tenantId(TENANT) }))
const auth = new DevAuthenticator("test", users)
const issuerSettings = await readFile(join(root, "deploy/compose/dex-mcp.yaml"), "utf8")
const [registry, closed, platform, postgres, temporal, catalog] = await Promise.all([
  startRegistry(),
  startClosedNetwork(),
  startPlatformNetwork((issuer, port) =>
    issuerSettings
      .replace(/^issuer: .*$/m, `issuer: ${issuer}`)
      .replace("0.0.0.0:5557", `0.0.0.0:${port}`)
      .replace(/^staticClients:[\s\S]*/m, `staticClients: [{ id: ${CLIENT}, name: due dates, secret: s }]`)
  ),
  startPostgres(),
  startTemporal(),
  mkdtemp(join(tmpdir(), "tool-catalog-"))
])
const pool = new pg.Pool({ connectionString: await postgres.database(), max: 5 })
// pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
pool.on("error", () => {})

let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let worker: Fiber.Fiber<unknown, unknown>

const send = async (path: string, headers: Record<string, string>, method: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { ...headers, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  return { status: response.status, body: await response.json() as any }
}
const as = (who: string, method: string, path: string, body?: unknown) =>
  send(path, { authorization: `Bearer ${auth.issue(who, Date.now())}` }, method, body)
const ok = async (who: string, method: string, path: string, body?: unknown) => {
  const response = await as(who, method, path, body)
  expect(response, `${method} ${path}`).toMatchObject({ status: 200 })
  return response.body
}
const installer = async (method: string, path: string, body?: unknown) => {
  const response = await send(`/installer${path}`, { "x-installer-token": "installer" }, method, body)
  expect(response, `${method} /installer${path}`).toMatchObject({ status: 200 })
  return response.body
}

beforeAll(async () => {
  // Where the server fetches the keys it checks tokens with, which is all it reaches.
  await platform.issuerOn(closed.name)
  // As CI does it, on a registry of this test's: the image is built from the reviewed files, and pinned by its digest.
  await run("docker", "build", "-q", "-t", `${TOOL}:tool-test`, `tools/${TOOL}`)
  const image = await registry.push(`${TOOL}:tool-test`, TOOL)
  await run("pnpm", "-s", "author", "pin-tool", `tools/${TOOL}`, image, "--catalog", catalog)

  const store = new PostgresStore(poolQueryable(pool))
  await Effect.runPromise(store.ensureSchema())
  app = createApp({
    store,
    auth,
    devAuth: auth,
    controller: await createTemporalController(temporal.address, TASK_QUEUE),
    ingestToken: "ingest",
    installerToken: "installer",
    plugins: await Effect.runPromise(loadPluginCatalog(catalog, staticSecrets({})))
  })
  const apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  // The worker reads the installation's client secret as it always does: from SECRET_<NAME>.
  process.env[CLIENT_SECRET] = "s"
  const env = {
    TEMPORAL_ADDRESS: temporal.address,
    TASK_QUEUE,
    CONTROL_API_URL: apiUrl,
    INGEST_TOKEN: "ingest",
    TENANT,
    AGENTS_DIR: catalog,
    CATALOG_DIR: catalog,
    MCP_OIDC_ISSUER: platform.issuer,
    OLLAMA_URL: await new Promise<string>((resolve) =>
      model.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(model.address() as AddressInfo).port}`))
    )
  }
  worker = Effect.runFork(
    program.pipe(Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })))
  )
}, 240_000)

afterAll(async () => {
  if (worker) await Effect.runPromise(Fiber.interrupt(worker))
  delete process.env[CLIENT_SECRET]
  api?.close()
  model.close()
  await app?.dispose()
  await pool.end()
  await Effect.runPromise(uninstall(TOOL, TENANT))
  await Promise.all([registry, platform, postgres, temporal].map((s) => s.stop()))
  await closed.stop()
  await run("docker", "rmi", "-f", `${TOOL}:tool-test`).catch(() => "")
  await rm(catalog, { recursive: true, force: true })
}, 60_000)

describe("a tool of our own", () => {
  it("is granted, installed on a closed network, and used by an agent in a run", async () => {
    const [plugin] = await ok("carol", "GET", "/api/plugins")
    expect(plugin).toMatchObject({ id: TOOL, version: "1.0.0" })
    await ok("carol", "POST", `/api/plugins/${TOOL}/grant`, {
      entryHash: plugin.hash,
      tools: [`${TOOL}.payment_due`],
      reason: "accounts work out due dates with it"
    })

    // What the installer does with a grant (its own process is tested in apps/installer), told where this test finds a
    // server that is on a network this process is not on.
    const [grant] = await installer("GET", "/grants")
    expect(grant).toMatchObject({ tenant: TENANT, serverId: TOOL, entryHash: plugin.hash, desired: "installed" })
    const loaded = await Effect.runPromise(loadInstalledEntry(catalog, TOOL))
    const url = `${await closed.near(CLIENT, loaded.entry.port)}/mcp`
    await Effect.runPromise(
      install({
        loaded,
        tenant: TENANT,
        secrets: staticSecrets({ [CLIENT]: ["s"] }),
        networks: { closed: closed.name, open: "not-made", platform: platform.name },
        database: { container: platform.postgres.container, user: "platform" },
        url
      }).pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnv({ env: { MCP_OIDC_ISSUER: platform.issuer } })
        )
      )
    )
    const { revision } = grant
    await installer("POST", "/hosts", {
      host: "this-machine",
      servers: [{ tenant: TENANT, serverId: TOOL, revision, phase: "ready", steps: [], url, healthy: true }]
    })

    // An agent and a job written in the console, admitted once a worker serves them.
    await ok("carol", "POST", "/api/definitions/agents", clerk)
    await ok("carol", "POST", "/api/definitions/jobs", {
      id: "when-to-pay",
      name: "When to pay an invoice",
      agentId: clerk.id,
      input: { invoice_date: "2026-11-25", days: 30, country: "IT" },
      manual: true
    })
    const job = async () => (await ok("mia", "GET", "/api/jobs")).find((j: { id: string }) => j.id === "when-to-pay")
    await expect.poll(async () => {
      const { release } = await job()
      const body = { release, view: ["operator"], edit: [], run: ["operator"] }
      return (await as("mia", "POST", "/api/jobs/when-to-pay/admit", body)).status
    }, { timeout: 60_000, interval: 500 }).toBe(200)
    expect((await job()).admission.versions.integrations).toEqual({ [TOOL]: plugin.hash })

    const { runId } = await ok("dave", "POST", "/api/jobs/when-to-pay/run", {})
    await expect.poll(async () => (await as("dave", "GET", `/api/runs/${runId}`)).body.run?.status, {
      timeout: 60_000
    }).toBe("succeeded")
    const done: RunDetail = await ok("dave", "GET", `/api/runs/${runId}`)
    expect(done.events.find((e) => e.kind === "tool_result")).toMatchObject({
      tool: `${TOOL}.payment_due`,
      ok: true,
      result: { rows: [{ known: true, due: "2026-12-28", weekday: "Monday" }] }
    })
    expect(JSON.stringify(done)).toContain("Pay by 2026-12-28: 2026-12-25 is Christmas Day")
  }, 180_000)
})
