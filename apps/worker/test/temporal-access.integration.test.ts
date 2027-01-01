// Who may do what in Temporal (docs/temporal-access-plan.md), with two tenants on a server that checks its callers: each
// tenant's worker is a process of its own, as deployed, with its own credential in a folder of secrets; the control API
// is on a real Postgres, with a credential for both. What is asked for as acme's worker is what someone who has taken it
// over could ask for. Only the model is scripted.
import { fileSecrets, temporalCredential } from "@agent-platform/arc-config"
import {
  AgentRegistry,
  Brain,
  CedarPolicyLive,
  fixedLimits,
  reporterLayerFromPromises,
  runtimeLayer,
  tenantQueue
} from "@agent-platform/arc-runtime"
import { runWorker } from "@agent-platform/arc-runtime/worker"
import {
  createApp,
  demoUsers,
  DevAuthenticator,
  loadPackCatalog,
  type RunController,
  temporalControllerScoped,
  tenantId,
  type User
} from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import {
  type GuardedTemporal,
  type Postgres,
  startGuardedTemporal,
  startPostgres,
  testPacksRoot
} from "@agent-platform/testing"
import { serve } from "@hono/node-server"
import { Client, Connection } from "@temporalio/client"
import { Effect, Exit, Layer, Scope } from "effect"
import { type ChildProcess, spawn } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"

const TASK_QUEUE = "desk"
const NAMESPACE = "desk-{tenant}"
type Tenant = "acme" | "globex"
const tenants: readonly Tenant[] = ["acme", "globex"]
const people: User[] = [
  ...demoUsers,
  { id: "gil", tenant: tenantId("globex"), roles: ["manager"], displayName: "Gil (manager)" },
  { id: "una", tenant: tenantId("globex"), roles: ["operator"], displayName: "Una (operator)" }
]
const who = {
  acme: { admin: "carol", manager: "mia", operator: "bob", approver: "alice" },
  globex: { admin: "zed", manager: "gil", operator: "una", approver: "zed" }
}

const listen = (server: Server) =>
  new Promise<string>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`))
  )

// ---- The parcels API: each tenant has its own key, so a refund says whose worker made it ----

const refunds: Record<string, number> = { "key-acme": 0, "key-globex": 0 }
const parcels = createServer((request, response) => {
  request.resume()
  request.on("end", () => {
    response.setHeader("content-type", "application/json")
    if (request.method !== "POST") {
      return response.end(JSON.stringify({ parcels: [{ parcelId: "p-7", postage: 12.5 }] }))
    }
    refunds[String(request.headers["x-api-key"])]! += 1
    response.end(JSON.stringify({ refundId: "r-1" }))
  })
})

// ---- The model: the lead has the reader find a parcel, and the payer refund it ----

const model = createServer((request, response) => {
  let body = ""
  request.on("data", (d) => (body += d))
  request.on("end", () => {
    const { messages, tools } = JSON.parse(body) as {
      messages: Array<{ content: string }>
      tools: Array<{ function: { name: string } }>
    }
    const user = messages[1]!.content
    const has = (name: string) => tools.some((t) => t.function.name === name)
    const step = user.match(/^\d+\. /gm)?.length ?? 0
    const note = { note_to_self: "as instructed" }
    const hand = (agent: string) => ["delegate", { ...note, tasks: [{ agent, task: "one parcel" }] }]
    const done = ["finish_run", { answer: "done" }]
    const [name, args] = has("delegate")
      ? step === 0 ? hand("parcel-reader") : step === 1 ? hand("parcel-payer") : done
      : has("parcels__refundPostage")
      ? step === 0 ? ["parcels__refundPostage", { ...note, parcelId: "p-7", amount: 12.5 }] : done
      : step === 0
      ? ["parcels__listLate", { ...note, days: 5 }]
      : done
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

// ---- The platform ----

const auth = new DevAuthenticator("test", people)
const scope = Scope.makeUnsafe()
let postgres: Postgres
let temporal: GuardedTemporal
let store: Awaited<ReturnType<typeof openStore>>
let controller: RunController
let app: ReturnType<typeof createApp>
let api: ReturnType<typeof serve>
let apiUrl = ""
let dir = ""
/** Temporal as the control API may use it: to look at what is there. */
let platform: Connection
/** What was started, to be stopped. */
const workers = {} as Record<Tenant, { process: ChildProcess; said: () => string; health: string }>

const tls = () => ({ serverRootCACertificate: Buffer.from(temporal.ca) })
const as = (apiKey: string | undefined) =>
  Connection.connect({ address: temporal.address, tls: tls(), ...(apiKey === undefined ? {} : { apiKey }) })
const tokenOf = (tenant: Tenant, seconds?: number) => temporal.token([`desk-${tenant}:write`], seconds)
const mount = (whose: string, credential: string) => writeFile(join(dir, whose, "temporal"), `${credential}\n`)
/** How whoever holds the secrets of `whose` reaches Temporal. */
const accessOf = (whose: string) => ({
  address: temporal.address,
  tls: undefined,
  authority: Buffer.from(temporal.ca),
  credential: temporalCredential(fileSecrets(join(dir, whose))),
  check: "1 second" as const
})

const call = async (user: string, method: string, path: string, body?: unknown) => {
  const response = await app.request(path, {
    method,
    headers: { authorization: `Bearer ${auth.issue(user, Date.now())}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  })
  return { status: response.status, body: await response.json() as any }
}
const ok = async (user: string, method: string, path: string, body?: unknown) => {
  const response = await call(user, method, path, body)
  expect(response, `${method} ${path}`).toMatchObject({ status: 200 })
  return response.body
}
const job = (tenant: Tenant) => `/api/jobs/${tenant}-late-parcels`
const runJob = async (tenant: Tenant): Promise<string> =>
  (await ok(who[tenant].operator, "POST", `${job(tenant)}/run`, {})).runId
const pendingOf = async (tenant: Tenant, runId: string) =>
  (await call(who[tenant].approver, "GET", `/api/runs/${runId}.1.1`)).body.approvals
    ?.find((a: { status: string }) => a.status === "pending") as { id: string } | undefined
/** Waits for the refund of a run to be asked for, and says under which approval. */
const untilAsked = async (tenant: Tenant, runId: string) => {
  let found: { id: string } | undefined
  await expect.poll(async () => (found = await pendingOf(tenant, runId)) !== undefined, { timeout: 45_000 }).toBe(true)
  return found!.id
}
const approve = (tenant: Tenant, id: string) =>
  ok(who[tenant].approver, "POST", `/api/approvals/${id}/decision`, { approved: true })
const resultOf = (tenant: Tenant, runId: string) =>
  new Client({ connection: platform, namespace: `desk-${tenant}` }).workflow.getHandle(runId).result() as Promise<
    { status: string }
  >

const startWorker = async (tenant: Tenant, ollama: string, agents: string) => {
  const port = await new Promise<number>((resolve) => {
    const probe = createServer()
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo
      probe.close(() => resolve(port))
    })
  })
  const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts"], {
    env: {
      PATH: process.env.PATH,
      TENANT: tenant,
      TEMPORAL_ADDRESS: temporal.address,
      TEMPORAL_TLS_CA: join(dir, "ca.pem"),
      TEMPORAL_CHECK_SECONDS: "1",
      TEMPORAL_NAMESPACE: NAMESPACE,
      TASK_QUEUE,
      SECRETS_PROVIDER: "file",
      SECRETS_DIR: join(dir, tenant),
      CONTROL_API_URL: apiUrl,
      INGEST_TOKEN: `ingest-${tenant}`,
      AGENTS_DIR: agents,
      REST_INTERNAL_HOSTS: "127.0.0.1",
      OLLAMA_URL: ollama,
      HEALTH_PORT: String(port)
    }
  })
  let said = ""
  for (const out of [child.stdout, child.stderr]) out.on("data", (d) => (said += d))
  workers[tenant] = { process: child, said: () => said, health: `http://127.0.0.1:${port}/readyz` }
}
const readiness = async (tenant: Tenant) =>
  fetch(workers[tenant].health).then(async (r) => ({ status: r.status, ...await r.json() as object }), () => undefined)

beforeAll(async () => {
  ;[postgres, temporal, dir] = await Promise.all([
    startPostgres(),
    startGuardedTemporal(),
    mkdtemp(join(tmpdir(), "temporal-access-"))
  ])
  const root = await as(temporal.token(["temporal-system:admin"]))
  await Promise.all(tenants.map((tenant) =>
    root.workflowService.registerNamespace({
      namespace: `desk-${tenant}`,
      workflowExecutionRetentionPeriod: { seconds: 86_400 as never }
    })
  ))
  await root.close()
  await writeFile(join(dir, "ca.pem"), temporal.ca)
  await Promise.all(["api", "agents", ...tenants].map((d) => mkdir(join(dir, d))))
  await mount("api", temporal.token(tenants.map((tenant) => `desk-${tenant}:write`)))
  await Promise.all(tenants.flatMap((tenant) => [
    mount(tenant, tokenOf(tenant)),
    writeFile(join(dir, tenant, "api-parcels"), `key-${tenant}`)
  ]))

  store = await openStore(postgres.url())
  platform = await as(temporal.token(tenants.map((tenant) => `desk-${tenant}:write`)))
  controller = await Effect.runPromise(
    temporalControllerScoped(accessOf("api"), tenants.map(tenantId), TASK_QUEUE, undefined, NAMESPACE).pipe(
      Effect.provideService(Scope.Scope, scope)
    )
  )
  const ofTenant = {
    teams: [],
    secrets: [],
    hookSecrets: ["hook-parcels"],
    apiKeys: { "api-parcels": ["127.0.0.1"] }
  }
  app = createApp({
    store: store.store,
    auth,
    devAuth: auth,
    controller,
    ingestTokens: { acme: "ingest-acme", globex: "ingest-globex" },
    scopes: { levels: ["organization", "tenant"], organization: {}, tenants: { acme: ofTenant, globex: ofTenant } },
    packs: await Effect.runPromise(loadPackCatalog(testPacksRoot))
  })
  apiUrl = await new Promise<string>((resolve) => {
    api = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => {
      resolve(`http://127.0.0.1:${info.port}`)
    })
  })
  const settings = { address: await listen(parcels), days: 5 }
  const ollama = await listen(model)
  await Promise.all(tenants.map(async (tenant) => {
    const { admin, manager } = who[tenant]
    const plan = await ok(admin, "POST", "/api/packs/parcel-desk/plan", { settings })
    expect(plan.blockers).toEqual([])
    await ok(admin, "POST", "/api/packs/parcel-desk/install", { settings, plan: plan.hash })
    await startWorker(tenant, ollama, join(dir, "agents"))
    // Its own answer, and not only some server's 200: the port was free a while ago, and other tests start servers.
    await vi.waitFor(async () => expect(await readiness(tenant)).toMatchObject({ status: 200, ready: true }), {
      timeout: 60_000,
      interval: 250
    })
    const { release } = (await ok(manager, "GET", "/api/jobs")).find((j: { id: string }) =>
      j.id === `${tenant}-late-parcels`
    )
    await ok(manager, "POST", `${job(tenant)}/admit`, { release, view: ["operator"], edit: [], run: ["operator"] })
  }))
}, 120_000)

afterAll(async () => {
  await Promise.all(
    Object.values(workers).map((w) =>
      new Promise<void>((resolve) => {
        if (w.process.exitCode !== null) return resolve()
        w.process.once("close", () => resolve())
        w.process.kill("SIGKILL")
      })
    )
  )
  api?.close()
  model.close()
  parcels.close()
  await app?.dispose()
  await Effect.runPromise(Scope.close(scope, Exit.void))
  await platform?.close()
  await store?.close()
  await Promise.all([postgres?.stop(), temporal?.stop()])
  if (dir) await rm(dir, { recursive: true, force: true })
}, 60_000)

describe("a tenant's own credential", () => {
  it("lets its runs go from start to an approved refund, by hand and by the schedule", async () => {
    const byHand = await runJob("acme")
    await approve("acme", await untilAsked("acme", byHand))
    expect(await resultOf("acme", byHand)).toMatchObject({ status: "succeeded" })
    expect(refunds["key-acme"]).toBe(1)

    // The schedule fires on the server, which starts the run without anyone's credential.
    const own = new Client({ connection: await as(tokenOf("acme")), namespace: "desk-acme" })
    await own.schedule.getHandle("job-acme-late-parcels").trigger()
    let scheduled = ""
    await expect.poll(async () => {
      const { info } = await own.schedule.getHandle("job-acme-late-parcels").describe()
      const [last] = info.recentActions
      scheduled = last?.action.type === "startWorkflow" ? last.action.workflow.workflowId : ""
      return scheduled
    }, { timeout: 20_000 }).toMatch(/^job-acme-late-parcels/)
    await approve("acme", await untilAsked("acme", scheduled))
    expect(await resultOf("acme", scheduled)).toMatchObject({ status: "succeeded" })
    expect(refunds["key-acme"]).toBe(2)
  }, 90_000)
})

describe("acme's credential in globex's namespace", () => {
  it(
    "approves, starts, reads, ends and takes over nothing, and globex's run still waits for its own approver",
    async () => {
      const theirs = await runJob("globex")
      const asked = await untilAsked("globex", theirs)
      const intruder = new Client({ connection: await as(tokenOf("acme")), namespace: "desk-globex" })
      const run = intruder.workflow.getHandle(`${theirs}.1.1`)
      const schedule = intruder.schedule.getHandle("job-globex-late-parcels")
      const forged = { approvalId: asked, approved: true, approver: "zed", tenant: "globex" }
      const waived = {
        agentId: "parcel-lead",
        tenant: "globex",
        requester: "una",
        input: {},
        approvalWaivers: ["parcels.refundPostage"]
      }
      const tries: Record<string, () => Promise<unknown>> = {
        "approve its refund": () => run.signal("approval", forged),
        "start a run with the approval waived": () =>
          intruder.workflow.start("agentRun", {
            taskQueue: tenantQueue(TASK_QUEUE, "globex"),
            workflowId: "forged",
            args: [waived]
          }),
        "look at its run": () => run.describe(),
        "read its record": () => run.fetchHistory(),
        "list its runs": () => intruder.workflow.list()[Symbol.asyncIterator]().next(),
        "kill its run": () => run.signal("kill"),
        "end its run": () => run.terminate(),
        "fire its schedule": () => schedule.trigger(),
        "delete its schedule": () => schedule.delete(),
        "poll its queue": () =>
          intruder.workflowService.pollWorkflowTaskQueue({
            namespace: "desk-globex",
            taskQueue: { name: tenantQueue(TASK_QUEUE, "globex") }
          })
      }
      for (const [what, attempt] of Object.entries(tries)) {
        const outcome = await attempt().then(() => "done", (e: any) => e.code ?? e.cause?.code ?? String(e))
        expect(outcome, what).toBe(7) // PERMISSION_DENIED
      }
      // Neither does a call with no credential, or a worker of ours that is pointed there.
      const stranger = new Client({ connection: await as(undefined), namespace: "desk-globex" })
      await expect(stranger.workflow.getHandle(`${theirs}.1.1`).signal("approval", forged)).rejects.toThrow()
      const services = runtimeLayer({
        tenant: "acme",
        registry: new AgentRegistry(),
        policy: CedarPolicyLive,
        limits: fixedLimits(1000),
        brain: Layer.succeed(Brain, { next: () => Effect.die("no work") } as never),
        reporter: reporterLayerFromPromises({} as never)
      })
      const pointedThere = await Effect.runPromiseExit(Effect.scoped(
        runWorker({
          layer: services,
          temporal: accessOf("acme"),
          namespace: "desk-globex",
          taskQueue: tenantQueue(TASK_QUEUE, "globex")
        }).pipe(Effect.timeout("20 seconds"))
      ))
      expect(JSON.stringify(pointedThere)).toContain("\"stage\":\"worker\"")

      expect((await pendingOf("globex", theirs))?.id).toBe(asked)
      expect(refunds["key-globex"]).toBe(0)
      await approve("globex", asked)
      expect(await resultOf("globex", theirs)).toMatchObject({ status: "succeeded" })
      expect(refunds["key-globex"]).toBe(1)
    },
    90_000
  )
})

describe("a worker whose credential runs out", () => {
  it("is not ready and gets no work, until its file is replaced: then it goes on, with no restart", async () => {
    await mount("acme", tokenOf("acme", 3))
    await expect.poll(() => readiness("acme"), { timeout: 20_000, interval: 200 })
      .toMatchObject({ status: 503, temporal: false, polling: true })
    expect(workers.acme.said()).toContain("Temporal does not answer for namespace desk-acme")
    // Globex's has nothing to do with it.
    expect(await readiness("globex")).toMatchObject({ status: 200, temporal: true })

    const waiting = await runJob("acme")
    await new Promise((r) => setTimeout(r, 2_000))
    expect(await pendingOf("acme", waiting)).toBeUndefined()

    await mount("acme", tokenOf("acme"))
    await expect.poll(() => readiness("acme"), { timeout: 20_000, interval: 200 })
      .toMatchObject({ status: 200, temporal: true })
    await approve("acme", await untilAsked("acme", waiting))
    expect(await resultOf("acme", waiting)).toMatchObject({ status: "succeeded" })
    expect(workers.acme.process.exitCode).toBeNull()
    expect(workers.acme.said()).toContain("the Temporal credential was replaced")
    for (const { said } of Object.values(workers)) expect(said()).not.toContain("eyJ") // no token is ever logged
  }, 90_000)

  // As when every key is replaced: the old worker has nothing to finish, and must not hold up the one that comes after it.
  it("stops within seconds although Temporal refuses it, and one that is let in stops at once", async () => {
    await mount("acme", tokenOf("acme", 3))
    await expect.poll(() => readiness("acme"), { timeout: 20_000, interval: 200 }).toMatchObject({ temporal: false })
    const stopping = (tenant: Tenant) =>
      new Promise<{ code: number | null; ms: number }>((resolve) => {
        const asked = Date.now()
        workers[tenant].process.once("exit", (code) => resolve({ code, ms: Date.now() - asked }))
        workers[tenant].process.kill("SIGTERM")
      })
    const [refused, taken] = await Promise.all([stopping("acme"), stopping("globex")])
    expect(refused.code).toBe(0)
    expect(refused.ms).toBeLessThan(15_000) // by itself the SDK may take 40 s
    expect(taken.code).toBe(0)
    expect(taken.ms).toBeLessThan(5_000)
    expect(workers.globex.said()).not.toContain("this worker's leave")
  }, 60_000)
})
