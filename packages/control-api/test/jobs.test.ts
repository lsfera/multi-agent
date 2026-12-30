import { fileConfig, staticConfig, tenantsRoot } from "@agent-platform/arc-config"
import { CedarLive } from "@agent-platform/cedar"
import { ScheduleClient } from "@temporalio/client"
import { type Duration, Effect } from "effect"
import { execFile, spawn } from "node:child_process"
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { type Agent, createApp, decodeJob, demoUsers, DevAuthenticator, type Job, loadJobs, seedDemoInto } from "../src"
import { isAllowed as isAllowedEffect } from "../src/domain/authz"
import { Unavailable } from "../src/domain/errors"
import { jobId, runId, tenantId } from "../src/domain/ids"
import { jobHash } from "../src/domain/jobs"
import type { Store } from "../src/store/store"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const job = (over: Record<string, unknown> = {}) => ({
  id: "refund-nightly",
  tenant: "acme",
  name: "Nightly refund check",
  agentId: "refund-agent",
  input: { orderId: "order-1" },
  manual: true,
  schedule: { cron: "0 2 * * *", timezone: "Europe/Rome", overlap: "skip" },
  ...over
})
const ok = (raw: unknown) => Effect.runPromise(Effect.result(decodeJob(raw))).then((r) => r._tag === "Success")

describe("job definitions", () => {
  it("accepts a cron schedule with a timezone and an interval schedule", async () => {
    expect(await ok(job())).toBe(true)
    expect(await ok(job({ schedule: { every: "15m", overlap: "buffer_one" } }))).toBe(true)
    expect(await ok(job({ schedule: undefined }))).toBe(true) // manual only
  })

  it("takes an event field with a name every object has, and refuses one the fixed input has", async () => {
    const push = (field: string) => ({
      eventType: "x",
      secret: "s",
      input: { [field]: "string" },
      ratePerMinute: 1,
      maxConcurrent: 1
    })
    expect(await ok(job({ push: push("constructor") }))).toBe(true)
    expect(await ok(job({ push: push("orderId") }))).toBe(false)
  })

  it("has the same version on a machine of another language", async () => {
    // Danish puts "aa" after "z".
    const [hash, sorted] = await promisify(execFile)(process.execPath, [
      "--import",
      "tsx",
      "-e",
      `import("./src/domain/jobs.ts").then(({ jobHash }) =>
        console.log(jobHash({ z: 1, aa: 2 }), ["z", "aa"].sort((a, b) => a.localeCompare(b)).join()))`
    ], { cwd: join(import.meta.dirname, ".."), env: { ...process.env, LC_ALL: "da_DK.UTF-8" } })
      .then(({ stdout }) => stdout.trim().split(" "))
    expect(sorted).toBe("z,aa")
    expect(hash).toBe(jobHash({ aa: 2, z: 1 }))
  })

  it.each([
    ["both cron and every", { schedule: { cron: "0 2 * * *", every: "1h", timezone: "UTC", overlap: "skip" } }],
    ["neither cron nor every", { schedule: { timezone: "UTC", overlap: "skip" } }],
    ["cron without a timezone", { schedule: { cron: "0 2 * * *", overlap: "skip" } }],
    ["an unknown timezone", { schedule: { cron: "0 2 * * *", timezone: "Mars/Olympus", overlap: "skip" } }],
    ["a cron with the wrong number of fields", { schedule: { cron: "0 2 * *", timezone: "UTC", overlap: "skip" } }],
    ["a zero interval", { schedule: { every: "0m", overlap: "skip" } }],
    ["no overlap policy", { schedule: { every: "1h" } }],
    ["a bad id", { id: "Bad Id" }],
    ["structured input", { input: { nested: { a: 1 } } }],
    ["no explicit manual flag", { manual: undefined }],
    ["a test that expects nothing", { test: { expect: {} } }],
    ["a test expecting a structure", { test: { expect: { a: { b: 1 } } } }]
  ])("rejects %s", async (_, over) => {
    expect(await ok(job(over))).toBe(false)
  })

  it("loads *.job.json files and refuses a bad or duplicate file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jobs-"))
    await writeFile(join(dir, "a.job.json"), JSON.stringify(job()))
    await writeFile(join(dir, "ignored.txt"), "not a job")
    expect((await Effect.runPromise(loadJobs(fileConfig({ documents: {}, folders: { jobs: dir } })))).map((j) => j.id))
      .toEqual(["refund-nightly"])
    await writeFile(join(dir, "b.job.json"), JSON.stringify(job({ name: "copy" })))
    expect(
      (await Effect.runPromise(Effect.result(loadJobs(fileConfig({ documents: {}, folders: { jobs: dir } })))))._tag
    ).toBe("Failure")
    const bad = await mkdtemp(join(tmpdir(), "jobs-"))
    await writeFile(join(bad, "x.job.json"), JSON.stringify(job({ manual: "yes" })))
    expect(
      (await Effect.runPromise(Effect.result(loadJobs(fileConfig({ documents: {}, folders: { jobs: bad } })))))._tag
    ).toBe("Failure")
  })
})

describe("the jobs in a tenant's folder", () => {
  const load = (documents: Record<string, unknown>, tenants = ["acme", "globex"]) =>
    loadJobs(
      staticConfig(Object.fromEntries(Object.entries(documents).map(([name, d]) => [name, JSON.stringify(d)]))),
      tenants
    )
  const refusal = async (documents: Record<string, unknown>) =>
    String((await Effect.runPromise(Effect.flip(load(documents)))).cause)
  const theirs = job({ id: "globex-check", tenant: "globex" })

  it("are loaded for each tenant there is, beside those that name their tenant in the folder of jobs", async () => {
    const content = {
      "jobs/old.job.json": job({ id: "old" }),
      "tenants/acme/jobs/mine.job.json": job({ id: "mine" }),
      "tenants/globex/jobs/theirs.job.json": theirs
    }
    const named = (jobs: readonly Job[]) => jobs.map((j) => `${j.tenant} ${j.id}`)
    expect(named(await Effect.runPromise(load(content)))).toEqual(["acme old", "acme mine", "globex globex-check"])
    // An installation without globex, from the same content.
    expect(named(await Effect.runPromise(load(content, ["acme"])))).toEqual(["acme old", "acme mine"])
  })

  it("cannot be another tenant's, or have an id that is taken by one", async () => {
    expect(await refusal({ "tenants/acme/jobs/x.job.json": theirs }))
      .toBe("tenants/acme/jobs/x.job.json: its tenant is globex")
    expect(
      await refusal({
        "tenants/acme/jobs/x.job.json": job({ id: "globex-check" }),
        "tenants/globex/jobs/x.job.json": theirs
      })
    ).toBe("duplicate job id globex-check")
  })

  it("load as they are in this repository, each for a team its tenant has", async () => {
    const { tenants } = JSON.parse(await readFile(join(tenantsRoot, "../config/scopes.json"), "utf8")) as {
      tenants: Record<string, { teams: string[] }>
    }
    const source = fileConfig({ documents: {}, folders: { tenants: tenantsRoot } })
    const jobs = await Effect.runPromise(loadJobs(source, Object.keys(tenants)))
    expect(jobs.map((j) => j.id)).toContain("holidays-italy")
    expect(jobs.filter((j) => j.team && !tenants[j.tenant]!.teams.includes(j.team))).toEqual([])
  })

  it("stop the API when one is wrong, which says which, and what content it has no tenant for", async () => {
    const root = await mkdtemp(join(tmpdir(), "tenants-"))
    await mkdir(join(root, "acme", "jobs"), { recursive: true })
    await mkdir(join(root, "acmee"))
    await writeFile(join(root, "README.md"), "Not a tenant.")
    await writeFile(join(root, "acme", "jobs", "x.job.json"), JSON.stringify(theirs))
    const { TEMPORAL_ADDRESS: _t, DATABASE_URL: _d, OIDC_ISSUER: _o, JOBS_DIR: _j, ...env } = process.env
    const server = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: { ...env, AUTH_MODE: "dev", PORT: "0", HOOK_PORT: "0", TENANTS_DIR: root },
      stdio: ["ignore", "pipe", "pipe"]
    })
    let said = ""
    server.stdout.on("data", (d) => (said += d))
    server.stderr.on("data", (d) => (said += d))
    expect(await new Promise((resolve) => server.once("close", resolve))).not.toBe(0)
    expect(said).toContain("tenants/acme/jobs/x.job.json: its tenant is globex")
    expect(said).toMatch(/no such tenant: the content of acmee$/m)
  }, 60_000)
})

const acme = tenantId("acme")
/** Changes the agents the store knows, as a worker registering them again would. */
const mapAgents = async (store: Store, f: (a: Agent) => Agent) => {
  for (const a of await Effect.runPromise(store.listAgents(acme))) await Effect.runPromise(store.upsertAgent(f(a)))
}
const removeAgents = async (store: Store) => {
  for (const a of await Effect.runPromise(store.listAgents(acme))) {
    await Effect.runPromise(store.deleteAgent(acme, a.id))
  }
}

async function setup(
  jobs: Job[],
  given?: Store,
  temporal?: Awaited<ReturnType<typeof freshTemporal>>,
  more: { pauseWaitLimit?: Duration.Input } = {}
) {
  const store = given ?? (await freshStore()).store
  if ((await Effect.runPromise(store.listAgents(acme))).length === 0) {
    await Effect.runPromise(seedDemoInto(store, Date.now()))
  }
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = temporal ?? await freshTemporal()
  const app = createApp({ store, auth: devAuth, devAuth, controller, jobs, ingestToken: "ingest", ...more })
  const as = (userId: string) => ({
    authorization: `Bearer ${devAuth.issue(userId, Date.now())}`,
    "content-type": "application/json"
  })
  const call = (method: string, path: string, userId: string, body?: unknown) =>
    app.request(`/api/jobs${path}`, {
      method,
      headers: as(userId),
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  /** The manager admits what the list shows: the release goes back with the assignments. */
  const admit = async (jobId: string, body: Record<string, unknown>) => {
    const listed = await (await call("GET", "", "mia")).json() as Array<{ id: string; release: string }>
    const release = listed.find((j) => j.id === jobId)?.release ?? "sha256:unseen"
    return call("POST", `/${jobId}/admit`, "mia", { release, ...body })
  }
  /** What a worker sends: the agent as the store knows it, with what changed. */
  const register = async (over: Record<string, unknown> = {}) => {
    const known = (await Effect.runPromise(store.listAgents(acme))).find((a) => a.id === "refund-agent")!
    const { capabilities, ...agent } = known
    return app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({ ...agent, capabilities, ...over })
    })
  }
  return { app, store, controller, probe, as, call, admit, register }
}
const decoded = async (raw: unknown) => Effect.runPromise(decodeJob(raw))
const grants = { view: ["operator", "approver"], edit: ["tenant_admin"], run: ["operator"] }
let jobs: Job[]
let t: Awaited<ReturnType<typeof setup>>
beforeEach(async () => {
  jobs = [
    await decoded(job()),
    await decoded(job({ id: "manual-only", name: "Manual", schedule: undefined })),
    await decoded(job({ id: "sched-only", name: "S", manual: false })),
    await decoded(job({ id: "other-tenant", tenant: "globex" }))
  ]
  t = await setup(jobs)
})
/** The jobs that have a schedule in Temporal: only an admitted job that runs on a schedule has one. */
const scheduled = async (c: { probe: Awaited<ReturnType<typeof freshTemporal>>["probe"] }) =>
  (await c.probe.schedules()).map((j) => j.jobId)

describe("catalog admission", () => {
  it("keeps a job out of the catalog until a manager admits it: nobody but managers and tenant admins sees it, nobody runs it, no schedule exists", async () => {
    expect(await (await t.call("GET", "", "bob")).json()).toEqual([])
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(403)
    const seen = await (await t.call("GET", "", "mia")).json()
    expect(seen.map((j: { id: string; admission: { status: string } }) => [j.id, j.admission.status])).toEqual([
      ["refund-nightly", "not_admitted"],
      ["manual-only", "not_admitted"],
      ["sched-only", "not_admitted"]
    ])
    expect((await (await t.call("GET", "", "carol")).json()).length).toBe(3)
    await t.app.ready()
    expect(await scheduled(t)).toEqual([])
  })

  it("only a manager of the tenant admits, and the grants are validated", async () => {
    for (const who of ["bob", "carol", "alice", "dave"]) {
      expect((await t.call("POST", "/refund-nightly/admit", who, grants)).status).toBe(403)
    }
    expect((await t.call("POST", "/refund-nightly/admit", "zed", grants)).status).toBe(404)
    expect((await t.admit("other-tenant", grants)).status).toBe(404)
    expect((await t.admit("refund-nightly", { view: ["wizard"], edit: [], run: [] })).status).toBe(
      400
    )
    expect((await t.admit("refund-nightly", { view: [] })).status).toBe(400)
    expect(await t.store.listAdmissions(tenantId("acme")).pipe(Effect.runPromise)).toEqual([])
  })

  it("admission applies the role assignments: view, run and edit are separate grants", async () => {
    expect((await t.admit("refund-nightly", grants)).status).toBe(200)
    const [admission] = await t.store.listAdmissions(tenantId("acme")).pipe(Effect.runPromise)
    expect(admission).toMatchObject({ jobId: "refund-nightly", approvedBy: "mia", grants })
    expect(admission!.definitionHash).toMatch(/^sha256:/)

    const view = async (u: string) => (await (await t.call("GET", "", u)).json()).map((j: { id: string }) => j.id)
    expect(await view("bob")).toEqual(["refund-nightly"]) // operator: view grant
    expect(await view("alice")).toEqual(["refund-nightly"]) // approver: view grant
    expect(await view("dave")).toEqual(["refund-nightly"]) // dave is also an operator

    // run: operators only (no per-run approval is created)
    expect((await t.call("POST", "/refund-nightly/run", "alice")).status).toBe(403)
    const ran = await t.call("POST", "/refund-nightly/run", "bob")
    expect(ran.status).toBe(200)
    expect((await t.probe.started()).map((s) => s.requester)).toEqual(["bob"])
    expect(await t.store.listApprovals(tenantId("acme"), "pending").pipe(Effect.runPromise)).toHaveLength(1) // only the seeded one: the run itself needed none

    // edit (pause): tenant admins only
    const pause = (u: string, paused: boolean) => t.call("POST", "/refund-nightly/pause", u, { paused })
    expect((await pause("bob", true)).status).toBe(403)
    expect((await pause("carol", true)).status).toBe(200)
    expect((await t.probe.schedules()).find((j) => j.jobId === "refund-nightly")?.paused).toBe(true)
    expect((await pause("carol", false)).status).toBe(200)
    expect((await t.call("POST", "/manual-only/pause", "carol", { paused: true })).status).toBe(403) // not admitted
  })

  it.each([["pause", true], ["resume", false]])(
    "keeps a %s made while the schedules are checked",
    async (_, paused) => {
      await t.admit("refund-nightly", grants)
      expect((await t.call("POST", "/refund-nightly/pause", "carol", { paused: !paused })).status).toBe(200)
      // Says when the person's change has to wait for the check, if it does: the check is let go then, or once the
      // change is answered.
      let waits = () => {}
      const waiting = new Promise<void>((resolve) => (waits = resolve))
      let held = false
      const withLock: Store["withLock"] = (key, effect) => {
        if (held && key === "schedules") waits()
        return t.store.withLock(key, effect)
      }
      const api = await setup(jobs, { ...t.store, withLock } as Store, t)
      // The check is held where it has read a schedule's state and not yet written it, inside the client's `update`.
      let read = () => {}
      let letGo = () => {}
      const hasRead = new Promise<void>((resolve) => (read = resolve))
      const gate = new Promise<void>((resolve) => (letGo = resolve))
      const client = ScheduleClient.prototype as unknown as {
        _updateSchedule: (...args: unknown[]) => Promise<unknown>
      }
      const write = client._updateSchedule
      const spy = vi.spyOn(client, "_updateSchedule").mockImplementationOnce(async function(this: unknown, ...args) {
        held = true
        read()
        await gate
        return write.apply(this, args)
      })
      try {
        const check = api.app.ready()
        await hasRead
        const change = Promise.resolve(api.call("POST", "/refund-nightly/pause", "carol", { paused }))
        await Promise.race([waiting, change])
        letGo()
        await check
        expect((await change).status).toBe(200)
        expect((await t.probe.schedules()).map((s) => s.paused)).toEqual([paused])
      } finally {
        letGo()
        spy.mockRestore()
      }
    }
  )

  it("makes no pause later of one it said had failed, having waited too long for its turn", async () => {
    await t.admit("refund-nightly", grants)
    const api = await setup(jobs, t.store, t, { pauseWaitLimit: "200 millis" })
    let letGo = () => {}
    const gate = new Promise<void>((resolve) => (letGo = resolve))
    let held = () => {}
    const holds = new Promise<void>((resolve) => (held = resolve))
    const holder = Effect.runPromise(t.store.withLock("schedules", Effect.promise(() => (held(), gate))))
    await holds
    let timer: NodeJS.Timeout | undefined
    try {
      const change = Promise.resolve(api.call("POST", "/refund-nightly/pause", "carol", { paused: true }))
      // Without a limit it is not answered while the lock is held.
      await Promise.race([change, new Promise((resolve) => (timer = setTimeout(resolve, 5_000)))])
      letGo()
      expect((await change).status).toBe(503)
      await holder
      // A turn of our own, behind any pause that would still be waiting for its.
      await Effect.runPromise(t.store.withLock("schedules", Effect.void))
      expect((await t.probe.schedules()).map((s) => s.paused)).toEqual([false])
    } finally {
      clearTimeout(timer)
      letGo()
    }
  })

  it("answers a pause for what became of it once its turn has come, however long the change takes", async () => {
    await t.admit("refund-nightly", grants)
    const api = await setup(jobs, t.store, t, { pauseWaitLimit: "1 second" })
    let begun = () => {}
    const hasBegun = new Promise<void>((resolve) => (begun = resolve))
    let letGo = () => {}
    const gate = new Promise<void>((resolve) => (letGo = resolve))
    let written: Promise<void> | undefined
    const real = t.controller.setSchedulePaused
    // As the real call is: nobody who stops waiting for it takes it back.
    t.controller.setSchedulePaused = (...asked) =>
      Effect.promise(() => {
        written = gate.then(() => Effect.runPromise(real(...asked)))
        begun()
        return written
      })
    let timer: NodeJS.Timeout | undefined
    try {
      const change = Promise.resolve(api.call("POST", "/refund-nightly/pause", "carol", { paused: true }))
      await hasBegun
      // Past the limit, with the change on its way.
      await Promise.race([change, new Promise((resolve) => (timer = setTimeout(resolve, 1_500)))])
      letGo()
      const { status } = await change
      await written
      const audit = await Effect.runPromise(t.store.listAudit(runId("-")))
      expect({
        status,
        paused: (await t.probe.schedules()).map((s) => s.paused),
        audit: audit.filter((a) => a.step === "job.schedule").map((a) => a.outcome)
      }).toEqual({ status: 200, paused: [true], audit: ["refund-nightly paused by carol"] })
    } finally {
      clearTimeout(timer)
      letGo()
    }
  })

  it("schedules exist only for admitted jobs; revoking removes them", async () => {
    await t.admit("refund-nightly", grants)
    expect(await scheduled(t)).toEqual(["refund-nightly"])
    await t.admit("manual-only", grants)
    // A job by hand has no schedule, admitted or not.
    expect(await scheduled(t)).toEqual(["refund-nightly"])
    expect((await t.call("DELETE", "/refund-nightly/admit", "bob")).status).toBe(403)
    expect((await t.call("DELETE", "/refund-nightly/admit", "mia")).status).toBe(200)
    expect(await scheduled(t)).toEqual([])
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(403)
    expect((await (await t.call("GET", "", "mia")).json())[0].admission.status).toBe("not_admitted")
  })

  it("a change in git makes the admission stale until a manager renews it", async () => {
    await t.admit("refund-nightly", grants)
    // The same database, a new deployment with a changed definition.
    const changed = await decoded(job({ input: { orderId: "order-2" } }))
    const next = await setup([changed, ...jobs.slice(1)], t.store, t)
    await next.app.ready()
    expect(await scheduled(next)).toEqual([]) // the schedule is gone, not silently kept
    const mine = await (await next.call("GET", "", "mia")).json()
    expect(mine[0].admission.status).toBe("stale")
    expect((await next.call("POST", "/refund-nightly/run", "bob")).status).toBe(403)
    expect(await (await next.call("GET", "", "bob")).json()).toEqual([])
    await next.admit("refund-nightly", grants)
    expect(await scheduled(next)).toEqual(["refund-nightly"])
    expect((await next.call("POST", "/refund-nightly/run", "bob")).status).toBe(200)
  })

  it("a changed agent spec makes it stale too, when both hashes are known", async () => {
    await mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash: "sha256:one" } : a))
    await t.admit("refund-nightly", grants)
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(200)
    await mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash: "sha256:two" } : a))
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(403)
  })

  it("a worker registering a changed agent removes the schedule at once; an unchanged one touches nothing", async () => {
    await mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash: "sha256:one" } : a))
    await t.admit("refund-nightly", grants)
    expect((await t.register()).status).toBe(200)
    const realSync = t.controller.syncSchedules
    let syncs = 0
    t.controller.syncSchedules = (j) => (syncs++, realSync(j))
    expect((await t.register()).status).toBe(200)
    expect([syncs, await scheduled(t)]).toEqual([0, ["refund-nightly"]])
    expect((await t.register({ specHash: "sha256:two" })).status).toBe(200)
    expect([syncs, await scheduled(t)]).toEqual([1, []])
  })

  it("checks schedules again on the next announcement when the check failed", async () => {
    await mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash: "sha256:one" } : a))
    await t.admit("refund-nightly", grants)
    const working = t.controller.syncSchedules
    t.controller.syncSchedules = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    expect((await t.register({ specHash: "sha256:two" })).status).toBe(503)
    expect(await scheduled(t)).toEqual(["refund-nightly"])
    t.controller.syncSchedules = working
    expect((await t.register()).status).toBe(200) // nothing new to write, but the check is still owed
    expect(await scheduled(t)).toEqual([])
    const realSync = t.controller.syncSchedules
    let syncs = 0
    t.controller.syncSchedules = (j) => (syncs++, realSync(j))
    await t.register()
    expect(syncs).toBe(0)
  })

  it("still owes a tenant its check when a look at every schedule then fails as a whole", async () => {
    await mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash: "sha256:one" } : a))
    await t.admit("refund-nightly", grants)
    await t.app.ready()
    await t.app.retrySchedules()
    const working = t.controller.syncSchedules
    t.controller.syncSchedules = () => Effect.fail(new Unavailable({ cause: "temporal is down" }))
    expect((await t.register({ specHash: "sha256:two" })).status).toBe(503)
    await t.app.retrySchedules() // the second round after the start: the tenant's own try, then every tenant's
    expect((await t.register()).status).toBe(503)
    expect(await scheduled(t)).toEqual(["refund-nightly"])
    t.controller.syncSchedules = working
    expect((await t.register()).status).toBe(200)
    expect(await scheduled(t)).toEqual([])
  })

  it("looks once more, later, at what a change left: Temporal's list may not have named a schedule just made", async () => {
    await t.admit("refund-nightly", grants)
    const asked: unknown[] = []
    const real = t.controller.syncSchedules
    // Withdrawn while the list does not name it yet: nothing is found to delete, and nothing fails.
    t.controller.syncSchedules = () => Effect.void
    expect((await t.call("DELETE", "/refund-nightly/admit", "mia")).status).toBe(200)
    t.controller.syncSchedules = (j, tenant) => (asked.push(tenant), real(j, tenant))
    expect(await scheduled(t)).toEqual(["refund-nightly"])

    // Not in the first round, which may come at once; in the second, and then no more.
    await t.app.retrySchedules()
    expect(asked).toEqual([])
    await t.app.retrySchedules()
    expect([asked, await scheduled(t)]).toEqual([["acme"], []])
    await t.app.retrySchedules()
    await t.app.retrySchedules()
    expect(asked).toEqual(["acme"])
  })

  /**
   * An API that starts with a job no longer admitted for it, while Temporal's list does not name the job's schedule
   * yet: the check at start finds nothing to delete, and nothing fails.
   */
  const startedBeforeListed = async () => {
    await t.admit("refund-nightly", grants)
    const changed = await decoded(job({ input: { orderId: "order-2" } }))
    const next = await setup([changed, ...jobs.slice(1)], t.store, t)
    const real = next.controller.syncSchedules
    next.controller.syncSchedules = () => Effect.void
    await next.app.ready()
    const asked: unknown[] = []
    const counted: typeof real = (j, tenant) => (asked.push(tenant), real(j, tenant))
    next.controller.syncSchedules = counted
    expect(await scheduled(next)).toEqual(["refund-nightly"])
    return { next, asked, counted }
  }

  it("looks once more at every schedule after it starts, in one pass", async () => {
    const { next, asked } = await startedBeforeListed()
    // Not in the first round, which comes at once; in the second, and then no more.
    await next.app.retrySchedules()
    expect(asked).toEqual([])
    await next.app.retrySchedules()
    expect([asked, await scheduled(next)]).toEqual([[undefined], []])
    await next.app.retrySchedules()
    await next.app.retrySchedules()
    expect(asked).toEqual([undefined])
  })

  it("makes that look again in the next round when it fails as a whole", async () => {
    const { next, asked, counted } = await startedBeforeListed()
    next.controller.syncSchedules = (_, tenant) =>
      Effect.suspend(() => (asked.push(tenant), Effect.fail(new Unavailable({ cause: "temporal is down" }))))
    await next.app.retrySchedules()
    await next.app.retrySchedules()
    expect([asked, await scheduled(next)]).toEqual([[undefined], ["refund-nightly"]])
    next.controller.syncSchedules = counted
    await next.app.retrySchedules()
    expect([asked, await scheduled(next)]).toEqual([[undefined, undefined], []])
    await next.app.retrySchedules()
    await next.app.retrySchedules()
    expect(asked).toEqual([undefined, undefined])
  })

  it("never runs two schedule checks at once", async () => {
    let running = 0
    let most = 0
    t.controller.syncSchedules = () =>
      Effect.gen(function*() {
        most = Math.max(most, ++running)
        yield* Effect.sleep("20 millis")
        running--
      })
    await Promise.all(["a", "b", "c"].map((id) => t.register({ id })))
    expect(most).toBe(1)
  })

  it("admission at startup: ready() restores schedules for admitted jobs", async () => {
    await t.admit("refund-nightly", grants)
    const restarted = await setup(jobs, t.store, t)
    await restarted.app.ready()
    expect(await scheduled(restarted)).toEqual(["refund-nightly"])
  })

  it("a manager can waive human approval for named write tools of scheduled runs; manual runs never get the waiver", async () => {
    const waived = await t.admit("refund-nightly", {
      ...grants,
      waiveApproval: ["payments.refund"]
    })
    expect(waived.status).toBe(200)
    expect((await t.probe.schedules()).map((x) => x.args)).toEqual([expect.objectContaining({
      jobId: "refund-nightly",
      approvalWaivers: ["payments.refund"],
      release: { id: expect.any(String) }
    })])
    const [view] = await (await t.call("GET", "", "mia")).json()
    expect(view).toMatchObject({ writeTools: ["payments.refund"], admission: { waivedTools: ["payments.refund"] } })
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(200)
    expect((await t.probe.started())[0]).not.toHaveProperty("approvalWaivers") // a human is there to approve
    const steps = (await t.store.listAudit(runId("-")).pipe(Effect.runPromise)).map((a) => a.outcome).join("\n")
    expect(steps).toContain("approval waived for scheduled runs: payments.refund")
    // renewing without the waiver takes it away
    await t.admit("refund-nightly", grants)
    expect((await t.probe.schedules()).map((x) => x.args)).toEqual([expect.objectContaining({
      jobId: "refund-nightly",
      approvalWaivers: [],
      release: { id: expect.any(String) }
    })])
  })

  it("refuses to waive approval for reads, unknown tools or what cannot be repeated safely", async () => {
    expect((await t.admit("refund-nightly", { ...grants, waiveApproval: ["orders.get"] })).status)
      .toBe(400)
    expect((await t.admit("refund-nightly", { ...grants, waiveApproval: ["nope"] })).status).toBe(
      400
    )
    expect(
      (await t.call("POST", "/refund-nightly/admit", "bob", { ...grants, waiveApproval: ["payments.refund"] })).status
    ).toBe(403)
    // A write that cannot be repeated safely always waits for a person.
    await mapAgents(t.store, (a) => ({
      ...a,
      tools: a.tools.map((x) => x.name === "payments.refund" ? { ...x, atMostOnce: true } : x)
    }))
    expect((await t.admit("refund-nightly", { ...grants, waiveApproval: ["payments.refund"] })).status).toBe(400)
  })

  it("is not admitted before a worker has registered its agent, or the admission would go stale as it does", async () => {
    await removeAgents(t.store)
    const refused = await t.admit("refund-nightly", { ...grants, waiveApproval: ["payments.refund"] })
    expect(refused.status).toBe(409)
    expect(JSON.stringify(await refused.json())).toContain("is not registered")
    expect(await t.store.listAdmissions(tenantId("acme")).pipe(Effect.runPromise)).toEqual([])
  })

  it("lists schedule state with the job, only for admitted ones", async () => {
    await t.admit("refund-nightly", grants)
    const list = await (await t.call("GET", "", "mia")).json()
    expect(list[0].schedule).toMatchObject({
      cron: "0 2 * * *",
      timezone: "Europe/Rome",
      overlap: "skip",
      paused: false,
      nextRuns: [expect.any(String), expect.any(String), expect.any(String)]
    })
    expect((await t.app.request("/api/jobs")).status).toBe(401)
  })

  it("refuses to start: scheduled-only jobs, other tenants, unregistered agents", async () => {
    for (const id of ["refund-nightly", "sched-only"]) await t.admit(`${id}`, grants)
    expect((await t.call("POST", "/sched-only/run", "bob")).status).toBe(409)
    expect((await t.call("POST", "/refund-nightly/run", "zed")).status).toBe(404)
    await removeAgents(t.store)
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(409)
    expect(await t.probe.started()).toEqual([])
  })

  const listed = async () =>
    (await (await t.call("GET", "", "mia")).json())[0] as { release: string; admission: { status: string } }
  const specIs = (specHash: string) => mapAgents(t.store, (a) => (a.id === "refund-agent" ? { ...a, specHash } : a))

  it("admits only the release the manager looked at", async () => {
    const seen = (await listed()).release
    expect(seen).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect((await t.call("POST", "/refund-nightly/admit", "mia", grants)).status).toBe(400) // none named
    await specIs("sha256:one") // the agent changes after the manager looked
    expect((await t.call("POST", "/refund-nightly/admit", "mia", { ...grants, release: seen })).status).toBe(409)
    expect(await t.store.listAdmissions(tenantId("acme")).pipe(Effect.runPromise)).toEqual([])
    expect((await listed()).release).not.toBe(seen)
    expect((await t.admit("refund-nightly", grants)).status).toBe(200)
  })

  it("gives every run of an admitted job its release, scheduled or started by hand", async () => {
    await specIs("sha256:one")
    await t.admit("refund-nightly", grants)
    const release = { id: (await listed()).release, agent: "sha256:one" }
    expect((await t.probe.schedules())[0]!.args.release).toEqual(release)
    await t.call("POST", "/refund-nightly/run", "bob")
    expect((await t.probe.started())[0]).toMatchObject({ release })
  })

  it("treats an admission that names no release as stale", async () => {
    await t.admit("refund-nightly", grants)
    const [admission] = await t.store.listAdmissions(tenantId("acme")).pipe(Effect.runPromise)
    const { release: _, ...before } = admission!
    await t.store.putAdmission(before).pipe(Effect.runPromise)
    expect((await listed()).admission.status).toBe("stale")
    expect((await t.call("POST", "/refund-nightly/run", "bob")).status).toBe(403)
  })

  it("admits the job's test with it: another expected answer needs a manager again", async () => {
    const tested = async (answer: string) =>
      setup([await decoded(job({ test: { expect: { answer } } })), ...jobs.slice(1)], t.store, t)
    const first = await tested("yes")
    await first.admit("refund-nightly", grants)
    const list = await (await first.call("GET", "", "mia")).json()
    expect(list[0]).toMatchObject({ test: { expect: { answer: "yes" } }, admission: { status: "admitted" } })
    const changed = await (await (await tested("no")).call("GET", "", "mia")).json()
    expect(changed[0].admission.status).toBe("stale")
  })

  it("audits admissions and revocations", async () => {
    await t.admit("refund-nightly", grants)
    await t.call("DELETE", "/refund-nightly/admit", "mia")
    const steps = (await t.store.listAudit(runId("-")).pipe(Effect.runPromise)).map((a) => a.step)
    expect(steps).toEqual(["job.admitted", "job.revoked"])
  })
})

describe("Cedar: job actions", () => {
  const isAllowed = (...a: Parameters<typeof isAllowedEffect>) =>
    Effect.runPromise(isAllowedEffect(...a).pipe(Effect.provide(CedarLive)))
  const user = (id: string) => demoUsers.find((u) => u.id === id)!
  const admitted = {
    type: "Job" as const,
    id: "j",
    tenant: "acme",
    job: { admitted: true, view: ["operator"], edit: ["tenant_admin"], run: ["operator"] }
  }
  const not = { type: "Job" as const, id: "j", tenant: "acme", job: { admitted: false, view: [], edit: [], run: [] } }

  it("grants follow the assignments, within the tenant", async () => {
    expect(await isAllowed(user("bob"), "jobs/run", admitted)).toBe(true)
    expect(await isAllowed(user("alice"), "jobs/run", admitted)).toBe(false)
    expect(await isAllowed(user("bob"), "jobs/pause", admitted)).toBe(false)
    expect(await isAllowed(user("carol"), "jobs/pause", admitted)).toBe(true)
    expect(await isAllowed(user("bob"), "jobs/read", admitted)).toBe(true)
    expect(await isAllowed(user("alice"), "jobs/read", admitted)).toBe(false)
    expect(await isAllowed(user("zed"), "jobs/read", admitted)).toBe(false)
    expect(await isAllowed(user("zed"), "jobs/run", admitted)).toBe(false)
  })
  it("a job that is not admitted can be seen and admitted by managers only (and seen by tenant admins), never run", async () => {
    expect(await isAllowed(user("bob"), "jobs/read", not)).toBe(false)
    expect(await isAllowed(user("mia"), "jobs/read", not)).toBe(true)
    expect(await isAllowed(user("carol"), "jobs/read", not)).toBe(true)
    for (const u of ["bob", "carol", "mia", "dave"]) {
      expect(await isAllowed(user(u), "jobs/run", not)).toBe(false)
      expect(await isAllowed(user(u), "jobs/pause", not)).toBe(false)
    }
    expect(await isAllowed(user("mia"), "jobs/admit", not)).toBe(true)
    for (const u of ["bob", "carol", "alice", "dave"]) expect(await isAllowed(user(u), "jobs/admit", not)).toBe(false)
    expect(await isAllowed(user("zed"), "jobs/admit", not)).toBe(false)
    expect(await isAllowed(user("mia"), "jobs/waive", not)).toBe(true)
    for (const u of ["bob", "carol", "alice", "dave", "zed"]) {
      expect(await isAllowed(user(u), "jobs/waive", not)).toBe(false)
    }
  })
})
