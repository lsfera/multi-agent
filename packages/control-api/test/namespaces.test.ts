import type { JobId, RunId, TenantId } from "@agent-platform/contracts"
import { Connection } from "@temporalio/client"
import { Effect } from "effect"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { createServer, type ServerHttp2Session, type ServerHttp2Stream } from "node:http2"
import type { AddressInfo } from "node:net"
import { describe, expect, inject, it, vi } from "vitest"
import {
  createApp,
  createTemporalController,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  type Job,
  type RunController,
  type User
} from "../src"
import type { SchedulesNotSet, Unavailable } from "../src/domain/errors"
import { approvalId, runId, tenantId } from "../src/domain/ids"
import { freshStore } from "./support/store"
import { makeNamespace, untilServed } from "./support/temporal"

// A Temporal namespace per tenant (TEMPORAL_NAMESPACE with {tenant}), on a real server: what the API asks reaches the
// tenant it is about, and one tenant's missing namespace is that tenant's trouble alone. No worker runs.

const [acme, globex, initech] = ["acme", "globex", "initech"].map(tenantId) as [TenantId, TenantId, TenantId]
const address = inject("temporalAddress")
const connection = await Connection.connect({ address })
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const failure = <E>(e: Effect.Effect<unknown, E>) => Effect.runPromise(Effect.flip(e))

/** Namespaces of this test's own for acme and globex; initech is a tenant whose namespace nobody made. */
const setup = async (tenants: readonly TenantId[] = [acme, globex, initech]) => {
  const base = `n${randomUUID().slice(0, 8)}`
  const pattern = `${base}-{tenant}`
  const [ofAcme, ofGlobex] = await Promise.all([
    makeNamespace(connection, `${base}-acme`),
    makeNamespace(connection, `${base}-globex`)
  ])
  await Promise.all([untilServed(ofAcme), untilServed(ofGlobex)])
  const controller = await createTemporalController(address, "agent-runs", undefined, pattern, tenants)
  return { base, controller, clients: { acme: ofAcme, globex: ofGlobex } }
}
type Setup = Awaited<ReturnType<typeof setup>>

const signalsOf = async (t: Setup, tenant: "acme" | "globex", id: RunId) => {
  const { events } = await t.clients[tenant].workflow.getHandle(id).fetchHistory()
  return (events ?? []).flatMap((e) => e.workflowExecutionSignaledEventAttributes?.signalName ?? [])
}
const schedulesOf = async (t: Setup, tenant: "acme" | "globex") => {
  const ids: string[] = []
  for await (const s of t.clients[tenant].schedule.list()) ids.push(s.scheduleId)
  return ids.sort()
}
const begin = (c: RunController, id: RunId, tenant: TenantId) =>
  run(c.start(id, { agentId: "a", tenant, requester: "bob", input: {} }))

const job = (id: string, tenant: TenantId): Promise<Job> =>
  run(decodeJob({
    id,
    tenant,
    name: id,
    agentId: "a",
    input: {},
    manual: true,
    schedule: { every: "1h", overlap: "skip" }
  }))
const scheduled = (j: Job) => ({ job: j, approvalWaivers: [], release: { id: "sha256:r" } })

/**
 * A Temporal that lets a client connect and then answers every other call with one gRPC status, or never. It is HTTP/2
 * with as much of gRPC on it as that takes.
 */
const unwell = async (status?: number) => {
  const sessions = new Set<ServerHttp2Session>()
  const server = createServer()
  server.on("session", (s) => sessions.add(s.on("error", () => {})))
  server.on("stream", (opened, headers) => {
    const stream = opened as ServerHttp2Stream
    stream.on("error", () => {})
    const head = { ":status": 200, "content-type": "application/grpc" }
    if (String(headers[":path"]).endsWith("/GetSystemInfo")) {
      stream.respond(head, { waitForTrailers: true })
      stream.on("wantTrailers", () => stream.sendTrailers({ "grpc-status": "0" }))
      stream.end(Buffer.alloc(5)) // one message, with nothing in it
    } else if (status !== undefined) {
      stream.respond({ ...head, "grpc-status": String(status) }, { endStream: true })
    }
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  return {
    address: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      sessions.forEach((s) => s.destroy())
      server.close()
    }
  }
}

describe("a Temporal that does not answer about its schedules", () => {
  // Side by side, as each may take the whole of the deadline.
  it("is given up on within some seconds, whether it refuses or says nothing", async () => {
    const [UNAVAILABLE, RESOURCE_EXHAUSTED] = [14, 8]
    const servers = await Promise.all([unwell(UNAVAILABLE), unwell(RESOURCE_EXHAUSTED), unwell()])
    let timer: NodeJS.Timeout | undefined
    try {
      const late = new Promise<string>((resolve) => (timer = setTimeout(resolve, 13_000, "still waiting")))
      const controllers = await Promise.all(
        servers.map((s) => createTemporalController(s.address, "agent-runs", undefined, "default"))
      )
      const asked = [
        ...controllers.map((c) => c.syncSchedules([])),
        // A person's pause, and what a move reads, of the one that says nothing.
        controllers[2]!.setSchedulePaused("j" as JobId, acme, true, "test"),
        controllers[2]!.scheduleStates(["j" as JobId], acme)
      ]
      const ended = await Promise.all(
        asked.map((a) => Promise.race([Effect.runPromise(Effect.flip(a)).then((e) => e._tag), late]))
      )
      expect(ended).toEqual(Array.from({ length: 5 }, () => "Unavailable"))
    } finally {
      clearTimeout(timer)
      servers.forEach((s) => s.close())
    }
  })
})

describe("a namespace per tenant", () => {
  it("has each tenant's run, decision, answer and kill in its own, also when two runs have one id", async () => {
    const t = await setup()
    const id = runId("run-same")
    // One namespace would refuse the second.
    expect(await begin(t.controller, id, acme)).toEqual({ started: true })
    expect(await begin(t.controller, id, globex)).toEqual({ started: true })
    expect(await begin(t.controller, id, globex)).toEqual({ started: false })

    await run(t.controller.deliverApproval(id, {
      approvalId: approvalId("appr-run-same-1"),
      approved: true,
      approver: "alice",
      tenant: acme
    }))
    await run(t.controller.deliverMessage(id, globex, { step: 0, text: "hello", by: "zed" }))
    await run(t.controller.kill(id, globex))
    expect(await signalsOf(t, "acme", id)).toEqual(["approval"])
    expect(await signalsOf(t, "globex", id)).toEqual(["message", "kill"])

    await t.clients.globex.workflow.getHandle(id).terminate("over")
    expect(await run(t.controller.isOpen(id, acme))).toBe(true)
    expect(await run(t.controller.isOpen(id, globex))).toBe(false)
  })

  it("knows a run only as its own tenant's", async () => {
    const t = await setup()
    const id = runId("run-of-acme")
    await begin(t.controller, id, acme)
    expect(await run(t.controller.isRunOf(id, acme))).toBe(true)
    expect(await run(t.controller.isRunOf(id, globex))).toBe(false)
  })

  it("sets, pauses and removes each tenant's schedules in its own, also when a tenant has no job left", async () => {
    const t = await setup([acme, globex])
    const [a, g] = [await job("a-digest", acme), await job("g-digest", globex)]
    await run(t.controller.syncSchedules([scheduled(a), scheduled(g)]))
    await vi.waitFor(async () => {
      expect([await schedulesOf(t, "acme"), await schedulesOf(t, "globex")]).toEqual([
        ["job-a-digest"],
        ["job-g-digest"]
      ])
    }, { timeout: 30_000, interval: 200 })
    await run(t.controller.setSchedulePaused(g.id, globex, true, "test"))
    const states = async (id: JobId, tenant: TenantId) => (await run(t.controller.scheduleStates([id], tenant)))[id]
    expect([(await states(a.id, acme))?.paused, (await states(g.id, globex))?.paused]).toEqual([false, true])
    expect(await states(g.id, acme)).toBeUndefined()

    // A change of acme's looks at acme's alone; every tenant's are looked at when none is named (at startup).
    await run(t.controller.syncSchedules([], acme))
    expect([await states(a.id, acme), (await states(g.id, globex))?.paused]).toEqual([undefined, true])
    await run(t.controller.syncSchedules([]))
    expect(await states(g.id, globex)).toBeUndefined()
  })

  it("leaves the others working when one tenant's does not answer, and says whose it is", async () => {
    const t = await setup()
    const [a, i] = [await job("a-digest", acme), await job("i-digest", initech)]
    const e = await failure(t.controller.syncSchedules([scheduled(a), scheduled(i)])) as SchedulesNotSet
    expect([e._tag, [...e.tenants]]).toEqual(["SchedulesNotSet", ["initech"]])
    expect(Object.keys(await run(t.controller.scheduleStates([a.id], acme)))).toEqual(["a-digest"])
    expect((await failure(t.controller.syncSchedules([scheduled(i)], initech)))._tag).toBe("Unavailable")
    // None at all is not a tenant's trouble.
    const none = await createTemporalController(address, "agent-runs", undefined, `${t.base}-no-{tenant}`, [acme])
    expect((await failure(none.syncSchedules([scheduled(a)])))._tag).toBe("Unavailable")
  })

  it("starts nothing for a tenant it was not told of, whose schedules it says are not set", async () => {
    const t = await setup([acme])
    const e = await failure(
      t.controller.start(runId("run-g"), { agentId: "a", tenant: globex, requester: "zed", input: {} })
    ) as Unavailable
    expect(e.cause).toBe("tenant globex has no Temporal namespace: it is not in scopes.json")
    const jobs = [scheduled(await job("a-digest", acme)), scheduled(await job("g-digest", globex))]
    expect([...(await failure(t.controller.syncSchedules(jobs)) as SchedulesNotSet).tenants]).toEqual(["globex"])
  })

  it("refuses at start a pattern or a tenant that makes no name", async () => {
    const make = (pattern: string, ...tenants: string[]) =>
      createTemporalController(address, "agent-runs", undefined, pattern, tenants.map(tenantId))
    await expect(make("agents-{tennant}", "acme")).rejects.toThrow("TEMPORAL_NAMESPACE")
    await expect(make("agents-{tenant}", "acme", "Globex Corp")).rejects.toThrow("\"Globex Corp\" cannot be part")
  })
})

describe("the API process with TEMPORAL_NAMESPACE", () => {
  /** The real server on config/scopes.json (acme and globex), until `done` is found in what it says or it ends. */
  const serverSays = (namespace: string, done: string) => {
    const { DATABASE_URL: _d, OIDC_ISSUER: _o, SCOPES_FILE: _s, ...env } = process.env
    const child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: {
        ...env,
        AUTH_MODE: "dev",
        PORT: "0",
        HOOK_PORT: "0",
        TEMPORAL_ADDRESS: address,
        TEMPORAL_NAMESPACE: namespace
      }
    })
    return new Promise<{ said: string; ended: number | null | undefined }>((resolve) => {
      let said = ""
      const heard = (chunk: Buffer) => {
        said += chunk.toString()
        if (!said.includes(done)) return
        resolve({ said, ended: undefined })
        child.kill("SIGKILL")
      }
      child.stdout.on("data", heard)
      child.stderr.on("data", heard)
      child.once("close", (code) => resolve({ said, ended: code }))
    })
  }

  it("has a namespace for each tenant of scopes.json, and starts though one is missing", async () => {
    const base = `p${randomUUID().slice(0, 8)}`
    await makeNamespace(connection, `${base}-acme`)
    const { said, ended } = await serverSays(`${base}-{tenant}`, "control api on")
    expect(ended).toBeUndefined()
    expect(said).toContain("the Temporal namespace of globex does not answer")
    expect(said).not.toContain("the Temporal namespace of acme")
  }, 60_000)

  it("does not start when none is there, or when the setting is misspelt", async () => {
    const [none, misspelt] = await Promise.all([
      serverSays(`p${randomUUID().slice(0, 8)}-{tenant}`, "control api on"),
      serverSays("agents-{tennant}", "control api on")
    ])
    expect([none.ended, misspelt.ended]).toEqual([1, 1])
    expect(misspelt.said).toContain("TEMPORAL_NAMESPACE is not a namespace")
  }, 60_000)
})

describe("the API over a namespace per tenant", () => {
  const people: User[] = [
    ...demoUsers,
    { id: "gil", tenant: globex, roles: ["manager"], displayName: "Gil" },
    { id: "ian", tenant: initech, roles: ["manager"], displayName: "Ian" }
  ]
  const tokens = { acme: "acme-token", globex: "globex-token", initech: "initech-token" }
  const managers = { acme: "mia", globex: "gil", initech: "ian" }
  type Tenant = keyof typeof tokens

  /** `given`: other jobs, and all of them in one namespace, as without `{tenant}`. */
  const setupApi = async (given?: { shared: readonly Job[] }) => {
    const own = await setup()
    const t = given
      ? { ...own, controller: await createTemporalController(address, "agent-runs", undefined, `${own.base}-acme`) }
      : own
    const { store } = await freshStore()
    const auth = new DevAuthenticator("test-secret", people)
    const jobs = given?.shared ?? [
      await job("acme-digest", acme),
      await job("globex-digest", globex),
      await job("initech-digest", initech)
    ]
    const app = createApp({ store, auth, devAuth: auth, controller: t.controller, jobs, ingestTokens: tokens })
    const report = (tenant: Tenant, path: string, body: Record<string, unknown>) =>
      app.request(`/internal${path}`, {
        method: "POST",
        headers: { "x-ingest-token": tokens[tenant], "content-type": "application/json" },
        body: JSON.stringify({ tenant, ...body })
      })
    const register = (tenant: Tenant) =>
      report(tenant, "/agents", {
        id: "a",
        name: "A",
        description: "",
        riskTier: "standard",
        capabilities: [],
        tools: [],
        limits: { maxSteps: 1, approvalTimeoutMs: 1 }
      })
    const call = (tenant: Tenant, method: string, path: string, body?: unknown) =>
      app.request(`/api/jobs${path}`, {
        method,
        headers: {
          authorization: `Bearer ${auth.issue(managers[tenant], Date.now())}`,
          "content-type": "application/json"
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      })
    const admit = async (tenant: Tenant, release: string) =>
      (await call(tenant, "POST", `/${tenant}-digest/admit`, { release, view: ["operator"], edit: [], run: [] })).status
    const releaseOf = async (tenant: Tenant) =>
      ((await (await call(tenant, "GET", "")).json()) as Array<{ release: string }>)[0]!.release
    const states = async (tenant: "acme" | "globex") =>
      Object.keys(await run(t.controller.scheduleStates([`${tenant}-digest` as JobId], tenantId(tenant))))
    const known = (id: string) => run(store.getRun(runId(id)))
    return { ...t, app, store, report, register, call, admit, releaseOf, states, known }
  }

  const reported = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    agentId: "a",
    status: "running",
    startedAt: "2026-12-24T08:00:00.000Z",
    requester: "x",
    summary: {},
    ...over
  })

  it("starts and admits while one tenant's namespace is missing, and sets that tenant's schedules once it is there", async () => {
    const t = await setupApi()
    for (const tenant of ["acme", "globex", "initech"] as const) {
      expect((await t.register(tenant)).status, tenant).toBe(tenant === "initech" ? 503 : 200)
    }
    expect(await t.admit("acme", await t.releaseOf("acme"))).toBe(200)
    expect(await t.states("acme")).toEqual(["acme-digest"])
    // Both jobs are alike but for their tenant, so the release globex's list gives differs only in the job.
    expect(await t.admit("globex", await t.releaseOf("globex"))).toBe(200)

    // An API that starts now: the tenant's trouble does not keep it from starting.
    await t.app.ready()
    await t.app.retrySchedules()
    expect([await t.states("acme"), await t.states("globex")]).toEqual([["acme-digest"], ["globex-digest"]])

    // The tenant itself is told: its own schedules could not be made to match.
    expect((await t.register("initech")).status).toBe(503)
    await untilServed(await makeNamespace(connection, `${t.base}-initech`))
    expect(await t.admit("initech", await t.releaseOf("initech"))).toBe(200)
    expect(Object.keys(await run(t.controller.scheduleStates(["initech-digest" as JobId], initech))))
      .toEqual(["initech-digest"])
  })

  it("in one shared namespace too, tells the tenant whose schedule Temporal refuses, and no other", async () => {
    // Past the checks a saved job gets (cron.ts): as if one had slipped through.
    const refused = {
      ...await job("globex-digest", globex),
      schedule: { cron: "61 * * * *", timezone: "UTC", overlap: "skip" as const }
    }
    const t = await setupApi({ shared: [await job("acme-digest", acme), refused] })
    for (const tenant of ["acme", "globex"] as const) expect((await t.register(tenant)).status, tenant).toBe(200)
    expect(await t.admit("globex", await t.releaseOf("globex"))).toBe(503)
    expect(await t.admit("acme", await t.releaseOf("acme"))).toBe(200)
    expect([await t.states("acme"), await t.states("globex")]).toEqual([["acme-digest"], []])
  })

  it("tries again by itself for a tenant whose schedules it owes, with no worker of that tenant's up", async () => {
    const t = await setupApi()
    await t.register("initech")
    const checks = vi.spyOn(t.controller, "syncSchedules")
    await t.app.retrySchedules()
    expect(checks.mock.calls.map(([, tenant]) => tenant)).toEqual(["initech"])
    await makeNamespace(connection, `${t.base}-initech`)
    await t.app.retrySchedules()
    await t.app.retrySchedules() // nothing is owed any more
    expect(checks).toHaveBeenCalledTimes(2)
  })

  it("looks once more at the others after it starts, once, while one tenant's namespace is missing", async () => {
    const t = await setupApi()
    await t.app.ready()
    // acme's job is not admitted, and its schedule is one that the check at start did not see.
    await run(t.controller.syncSchedules([scheduled(await job("acme-digest", acme))], acme))
    await vi.waitFor(async () => expect(await schedulesOf(t, "acme")).toEqual(["job-acme-digest"]), {
      timeout: 30_000,
      interval: 200
    })
    const checks = vi.spyOn(t.controller, "syncSchedules")
    await t.app.retrySchedules()
    expect(await t.states("acme")).toEqual(["acme-digest"])
    await t.app.retrySchedules()
    expect(await t.states("acme")).toEqual([])
    await t.app.retrySchedules()
    await t.app.retrySchedules()
    // initech is owed, and tried each round; every tenant was looked at once.
    expect(checks.mock.calls.map(([, tenant]) => tenant ?? "every").sort())
      .toEqual(["every", "initech", "initech", "initech", "initech"])
  })

  it("does not let a tenant take another's next scheduled run by starting its id in its own namespace", async () => {
    const t = await setupApi()
    const id = "job-globex-digest-2026-12-24T08:00:00Z"
    const member = `${id}.0.1`
    // acme's worker may start what it likes in its own namespace, so Temporal does have these as acme's.
    for (const taken of [id, member]) {
      await begin(t.controller, runId(taken), acme)
      expect(await run(t.controller.isRunOf(runId(taken), acme))).toBe(true)
      expect((await t.report("acme", "/runs", reported(taken))).status, taken).toBe(403)
      expect(await t.known(taken)).toBeUndefined()
    }
    // The real ones, when their time comes.
    for (const own of [id, member]) {
      await begin(t.controller, runId(own), globex)
      expect((await t.report("globex", "/runs", reported(own))).status, own).toBe(200)
      expect((await t.known(own))?.tenant).toBe("globex")
    }
  })

  it("holds a job made in the console to its tenant too, and still takes the last runs of a deleted one", async () => {
    const t = await setupApi()
    const made = await job("globex-weekly", globex)
    await run(t.store.insertJobDefinition({
      id: made.id,
      tenant: globex,
      job: made,
      createdBy: "zed",
      createdAt: "2026-12-24T07:00:00.000Z"
    }))
    const id = "job-globex-weekly-2026-12-24T08:00:00Z"
    await begin(t.controller, runId(id), acme)
    expect((await t.report("acme", "/runs", reported(id))).status).toBe(403)
    await begin(t.controller, runId(id), globex)
    await run(t.store.deleteJobDefinition(globex, made.id))
    expect((await t.report("globex", "/runs", reported(id))).status).toBe(200)
  })
})
