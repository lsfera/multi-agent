import { type SecretStore, staticSecrets } from "@agent-platform/arc-config"
import { CedarLive } from "@agent-platform/cedar"
import { Effect } from "effect"
import { execFile } from "node:child_process"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest"
import { decodeJob, type PluginCatalog, type Scopes } from "../src"
import type { PeerCatalog } from "../src/catalog/peers"
import { Unauthenticated } from "../src/domain/errors"
import { runId, tenantId } from "../src/domain/ids"
import type { Agent, Run } from "../src/domain/types"
import type { ApiServices } from "../src/service"
import {
  apiLayer,
  drainTenant,
  eraseLeftTenant,
  letTenantGo,
  openTenant,
  pauseTenant,
  planMove,
  type Survey,
  surveyTenant,
  takeTenant,
  tenantJobContexts,
  testTenant
} from "../src/service"
import { poolQueryable } from "../src/store/migrations"
import { exportTenant } from "../src/store/tenant-copy"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// The steps of moving a tenant, each on an installation of its own: a real Postgres and a Temporal namespace for each. No
// worker runs: what a run does is the installation test's (deploy/hosts), and a run ends here when the test closes it.

const acme = tenantId("acme")
const quick = { waitMs: 60_000, quietMs: 300, everyMs: 50 }
const entry = {
  teams: ["billing"],
  secrets: ["acme-llm"],
  hookSecrets: ["acme-hook"],
  databases: [],
  skills: [],
  peers: []
}
const scopes: Scopes = {
  levels: ["organization", "tenant"],
  organization: { "llm.anthropic.apiKey": { secret: "org-llm", allowOverride: true } },
  tenants: { acme: { ...entry, apiKeys: { "acme-mail": ["mail.example.com"] } }, globex: { teams: [], secrets: [] } }
}
const base = { tenant: "acme", name: "J", agentId: "clerk", input: { x: 1 }, manual: true }
const inGit = [
  { ...base, id: "nightly", schedule: { every: "1h", overlap: "skip" } },
  { ...base, id: "hourly", schedule: { every: "2h", overlap: "skip" } }
]
const clerk: Agent = {
  tenant: acme,
  id: "clerk",
  name: "Clerk",
  description: "d",
  riskTier: "standard",
  specHash: "sha256:clerk",
  capabilities: [],
  tools: [],
  limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
}
const servers = (hash: string): PluginCatalog => ({
  list: () => [{
    id: "kb",
    title: "KB",
    publisher: "p",
    description: "d",
    license: "MIT",
    version: "1",
    image: "x@sha256:a",
    source: "manual",
    hash,
    assessment: [],
    secrets: [],
    tools: []
  }],
  content: () => undefined,
  call: () => Effect.succeed({})
})

interface Differences {
  readonly peers?: PeerCatalog
  readonly scopes?: Scopes
  readonly secrets?: SecretStore
  readonly jobs?: readonly object[]
  readonly plugins?: PluginCatalog
}
const place = async (
  {
    jobs: files = inGit,
    peers,
    plugins = servers("sha256:kb"),
    scopes: names = scopes,
    secrets = staticSecrets({
      "acme-hook": ["h"],
      "acme-llm": ["k"]
    })
  }: Differences = {}
) => {
  const { pool, store, url } = await freshStore()
  const { controller, probe } = await freshTemporal()
  const db = poolQueryable(pool)
  const jobs = await Promise.all(files.map((j) => Effect.runPromise(decodeJob(j))))
  const layer = apiLayer({
    store,
    controller,
    jobs,
    scopes: names,
    plugins,
    ...(peers === undefined ? {} : { peers }),
    auth: { authenticate: () => Effect.fail(new Unauthenticated()) },
    cedar: CedarLive
  })
  const run = <A, E>(program: Effect.Effect<A, E, ApiServices>) => Effect.runPromise(Effect.provide(program, layer))
  /** The tenant has an agent, and a manager has admitted its jobs. */
  const working = async () => {
    await run(store.announceAgent(clerk, {}))
    for (const { job, release } of await run(tenantJobContexts({ tenant: acme }))) {
      await run(store.putAdmission({
        tenant: acme,
        jobId: job.id,
        definitionHash: release.content.job,
        release: release.hash,
        grants: { view: [], edit: [], run: [] },
        waivedTools: [],
        approvedBy: "mia",
        approvedAt: "2026-12-20T10:00:00.000Z"
      }))
    }
    await run(Effect.flatMap(pauseTenant(acme), () => openTenant(acme, false))) // makes its schedules
  }
  const going = async (id: string, status: Run["status"] = "running") => {
    const at = { agentId: "clerk", tenant: acme, requester: "bob" }
    await run(controller.start(runId(id), { ...at, input: {} }))
    await run(store.upsertRun({ ...at, id: runId(id), status, startedAt: new Date().toISOString(), summary: {} }))
  }
  const ended = async (id: string) => {
    await probe.close(runId(id))
    const run_ = await run(store.getRun(runId(id)))
    if (run_) await run(store.upsertRun({ ...run_, status: "succeeded", outcome: "succeeded" }))
  }
  return { controller, db, ended, going, pool, probe, run, secrets, store, url, working }
}
type Place = Awaited<ReturnType<typeof place>>
const move = (p: Place) => p.run(p.store.getMove(acme))
const lines = async (p: Place) => {
  const out: string[] = []
  await exportTenant(p.db, acme, "2026-12-25T10:00:00.000Z", async (line) => void out.push(line))
  return out
}
const until = async <A>(ask: () => Promise<A | false>): Promise<A> => {
  for (let i = 0; i < 200; i++) {
    const got = await ask()
    if (got) return got
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error("not within 10 s")
}
async function* fileOf(all: readonly string[]) {
  yield* all
}

describe("pausing", () => {
  it("takes the schedules away and keeps which of them people had paused", async () => {
    const p = await place()
    await p.working()
    await p.run(p.controller.setSchedulePaused("hourly" as never, acme, true, "by mia"))
    await p.run(pauseTenant(acme))
    expect(await p.probe.schedules()).toEqual([])
    expect(await move(p)).toMatchObject({ state: "paused", schedules: { nightly: false, hourly: true } })
    // Once more, as after a command that was cut off: what was known of the schedules stays known.
    await p.run(pauseTenant(acme))
    expect(await move(p)).toMatchObject({ schedules: { nightly: false, hourly: true } })

    await p.run(openTenant(acme, false))
    expect(await move(p)).toBeUndefined()
    expect((await p.probe.schedules()).map((s) => [s.jobId, s.paused])).toEqual([["hourly", true], ["nightly", false]])
    const audit = await p.pool.query(
      "SELECT step FROM audit WHERE tenant = 'acme' AND step LIKE 'tenant.%' ORDER BY seq DESC LIMIT 2"
    )
    expect(audit.rows.map((r) => r.step)).toEqual(["tenant.resumed", "tenant.paused"])
  })

  it("waits for the runs under way, and is done when they have ended", async () => {
    const p = await place()
    await p.working()
    await p.going("run-1")
    // One that Temporal has and no worker has reported.
    await p.run(p.controller.start(runId("run-2"), { agentId: "clerk", tenant: acme, requester: "bob", input: {} }))
    await p.run(pauseTenant(acme))
    const said: string[] = []
    let over = false
    const waiting = p.run(drainTenant(acme, quick, (l) => Effect.sync(() => void said.push(l)))).finally(() =>
      over = true
    )
    await expect.poll(() => said, { timeout: 15_000 }).toContain("2 runs under way")
    await p.ended("run-1")
    await expect.poll(() => said, { timeout: 15_000 }).toContain("1 runs under way")
    expect(over).toBe(false)
    await p.ended("run-2")
    expect(await waiting).toEqual([])
    expect(await p.probe.signals(runId("run-1"), "kill")).toEqual([])
  })

  it("stops and names what has not ended at the deadline, a run that waits for a person too", async () => {
    const p = await place()
    await p.working()
    await p.going("run-1", "waiting_approval")
    await p.run(p.controller.start(runId("run-2"), { agentId: "clerk", tenant: acme, requester: "bob", input: {} }))
    await expect.poll(() => p.run(p.controller.openRuns(acme)), { timeout: 10_000 }).toHaveLength(2)
    await p.run(pauseTenant(acme))
    const waiting = p.run(drainTenant(acme, { ...quick, waitMs: 200, stopMs: 60_000 }))
    for (const id of ["run-1", "run-2"]) {
      await expect.poll(async () => (await p.probe.signals(runId(id), "kill")).length, { timeout: 15_000 }).toBe(1)
      await p.ended(id)
    }
    expect(await waiting).toEqual(["run-1", "run-2"])
    expect((await p.run(p.store.listAudit(runId("run-1")))).map((a) => [a.step, a.outcome])).toEqual([
      ["kill", "requested by operator (moving the tenant)"]
    ])
  })

  it("says which runs do not end although they were stopped", async () => {
    const p = await place()
    await p.working()
    await p.going("run-1")
    await p.run(pauseTenant(acme))
    await expect(p.run(drainTenant(acme, { ...quick, waitMs: 0, stopMs: 500 }))).rejects.toThrow(
      "these runs do not end, although they were stopped: run-1"
    )
  })

  it("waits until a decision has reached its run", async () => {
    const p = await place()
    await p.working()
    await p.pool.query(
      `INSERT INTO runs (id, tenant, agent_id, status, started_at, requester, summary) VALUES ('r','acme','clerk','succeeded',now(),'bob','{}')`
    )
    await p.pool.query(
      "INSERT INTO approvals VALUES ('appr-r-1','r','acme','bob',1,'approved',null,null,null,'zoe',now(),null,true)"
    )
    await p.run(pauseTenant(acme))
    let over = false
    const waiting = p.run(drainTenant(acme, quick)).finally(() => over = true)
    await new Promise((r) => setTimeout(r, 800))
    expect(over).toBe(false)
    await p.pool.query("UPDATE approvals SET to_deliver = false")
    expect(await waiting).toEqual([])
  })

  it("is only of a tenant that works here", async () => {
    const p = await place()
    await p.run(p.store.setMove(undefined, { tenant: acme, state: "moved", since: "x", to: "https://own.example" }))
    await expect(p.run(pauseTenant(acme))).rejects.toThrow("acme does not work here: it has moved")
    await expect(p.run(drainTenant(acme, quick))).rejects.toThrow("acme is not paused here")
    await expect(p.run(openTenant(acme, false))).rejects.toThrow("acme works at https://own.example now")
  })
})

describe("the plan", () => {
  /** What is found at a place that differs like this, for a tenant that works at another. */
  const planned = async (
    differences: Differences,
    before: (to: Place) => Promise<unknown> = async () => {},
    from?: Place
  ) => {
    const [source, to] = await Promise.all([from ?? place(), place(differences)])
    if (!from) await source.working()
    await before(to)
    const survey = await source.run(surveyTenant(source.db, source.secrets, acme))
    return to.run(planMove(to.db, to.secrets, JSON.parse(JSON.stringify(survey)) as Survey))
  }
  const served = (to: Place) => to.run(to.store.announceAgent(clerk, {}))

  it("finds nothing where all is there", async () => {
    expect(await planned({}, served)).toEqual({ stops: [], missing: [], notes: [] })
  })

  it("names what is not there, and lets the operator decide", async () => {
    const from = await place()
    await from.working()
    const at = "2026-12-20T10:00:00.000Z"
    await from.run(from.store.putGrant({
      tenant: acme,
      serverId: "kb",
      entryHash: "sha256:kb",
      tools: [],
      reason: "r",
      grantedBy: "carol",
      grantedAt: at,
      desired: "installed",
      revision: 1,
      phase: "ready",
      steps: [],
      updatedAt: at
    }))
    await from.going("run-1")
    const { missing, notes, stops } = await planned(
      {
        scopes: {
          ...scopes,
          organization: { "llm.anthropic.apiKey": { secret: "own-llm", allowOverride: true } },
          tenants: { acme: { ...entry, teams: [], apiKeys: { "acme-mail": ["mail.other.example"] } } }
        },
        secrets: staticSecrets({ "acme-llm": ["k"] }),
        plugins: servers("sha256:kb-2")
      },
      (to) => to.run(to.store.announceAgent({ ...clerk, specHash: "sha256:older" }, {})),
      from
    )
    expect(stops).toEqual([])
    expect(missing).toEqual([
      "scopes.json: team billing",
      "scopes.json: API key and host acme-mail -> mail.example.com",
      "the secret acme-hook has no value",
      "agent clerk is another version here",
      "tool server kb is another version here"
    ])
    expect(notes).toEqual([
      "llm.anthropic.apiKey is the secret own-llm here and org-llm there: managers admit the jobs that use it again",
      "1 runs were under way there: they end before it moves, or are stopped"
    ])
  })

  it("stops at what cannot be mended later", async () => {
    const taken = [{ ...base, id: "nightly", tenant: "globex" }]
    expect((await planned({ jobs: taken }, served)).stops).toEqual(["the job id nightly is another tenant's here"])
    expect((await planned({ scopes: { ...scopes, tenants: {} } }, served)).stops).toEqual([
      "scopes.json does not name acme"
    ])
    expect((await planned({}, (to) => to.working())).stops).toEqual([
      "acme works here already: it has audit, job_admissions"
    ])
    const older = await planned({}, async (to) => {
      await served(to)
      await to.pool.query("DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)")
    })
    expect(older.stops).toEqual([expect.stringMatching(/database is at version \d+ here and at \d+ there: bring both/)])
  })

  it("compares the remote agents of git, and not those added here, which go with the data", async () => {
    const stock = {
      id: "stock",
      card: "https://stock.example.com/card",
      skill: "stock",
      description: "Stock",
      classification: "internal" as const,
      capability: "stock.ask",
      timeoutSeconds: 60
    }
    const listed = { ...scopes, tenants: { ...scopes.tenants, acme: { ...entry, peers: ["stock"] } } }
    const from = await place({ scopes: listed, peers: { list: () => [stock] } })
    await from.working()
    const peer = { ...stock, id: "forecast", capability: "forecast.ask" }
    await from.run(
      from.store.insertPeerDefinition({
        tenant: acme,
        id: "forecast",
        peer,
        createdBy: "carol",
        createdAt: "2027-01-01T10:00:00.000Z"
      })
    )
    const survey = await from.run(surveyTenant(from.db, from.secrets, acme))
    expect(Object.keys(survey.sources)).toEqual(["peer:stock"])
  })

  it("is not made of a tenant that has nothing here", async () => {
    const p = await place()
    await expect(p.run(surveyTenant(p.db, p.secrets, acme))).rejects.toThrow("acme has nothing here")
  })

  it("says after the arrival which jobs a manager has to admit again", async () => {
    const [from, to] = await Promise.all([place(), place()])
    await from.working()
    const survey = await from.run(surveyTenant(from.db, from.secrets, acme))
    await from.run(pauseTenant(acme))
    await to.run(takeTenant(to.db, acme, fileOf(await lines(from))))
    // Its worker there serves another version of the agent.
    await to.run(to.store.announceAgent({ ...clerk, specHash: "sha256:newer" }, {}))
    expect([...(await to.run(planMove(to.db, to.secrets, survey))).notes].sort()).toEqual([
      "a manager has to admit the job hourly again",
      "a manager has to admit the job nightly again"
    ])
    await to.run(to.store.announceAgent(clerk, { forMs: 0 }))
    expect(await to.run(planMove(to.db, to.secrets, survey))).toEqual({ stops: [], missing: [], notes: [] })
  })
})

describe("trying it where it goes to", () => {
  const grant = (phase: string, detail?: string) => ({
    ...{ tenant: "acme", serverId: "kb", entryHash: "h", tools: [], reason: "r", grantedBy: "c", grantedAt: "x" },
    ...{ desired: "installed", revision: 1, phase, steps: [], updatedAt: "x", ...(detail ? { detail } : {}) }
  })
  const tested = [
    { ...base, id: "sums", test: { expect: { total: 7 } } },
    { ...base, id: "orders", test: { expect: { total: 7 } } },
    { ...base, id: "wrong", test: { expect: { total: 8 } } },
    { ...base, id: "untested" }
  ]

  it("waits for the tool servers, and tests each admitted job that has a test", async () => {
    const p = await place({ jobs: tested })
    await p.working()
    await p.pool.query("INSERT INTO plugin_grants VALUES ('acme','kb',1,$1)", [grant("installing")])
    const trying = p.run(testTenant(acme, { waitMs: 60_000, everyMs: 50 }))
    await new Promise((r) => setTimeout(r, 300))
    expect(await p.run(p.store.listUnendedRuns(acme))).toEqual([]) // no job is tried without its tools
    await p.pool.query("UPDATE plugin_grants SET doc = $1", [grant("ready")])

    // As a worker would report: two answer, and the third reaches a write.
    const started = await until(async () => {
      const runs = await p.run(p.store.listUnendedRuns(acme))
      return runs.length === 3 && runs
    })
    for (const run of started) {
      expect(run.trial).toBe(true)
      const wrote = run.id.startsWith("test-orders-")
      if (!wrote) {
        await p.run(p.store.appendRunEvent({
          ...{ id: `${run.id}:1:model`, runId: run.id, ts: new Date().toISOString(), step: 1, attempt: 1 },
          ...{ kind: "model", calls: [], proposal: { type: "finish", output: { total: 7 } }, durationMs: 1 }
        }))
      }
      await p.run(p.store.upsertRun({ ...run, status: "succeeded", outcome: wrote ? "would_write" : "succeeded" }))
    }
    expect([...await trying].sort((a, b) => a.what.localeCompare(b.what))).toEqual([
      { what: "job orders" },
      { what: "job sums" },
      { what: "job wrong", problem: "total: expected 8, got 7" },
      { what: "tool server kb" }
    ])
  })

  it("names what does not come up in time", async () => {
    const p = await place({ jobs: tested.slice(0, 1) })
    await p.working()
    await p.pool.query("INSERT INTO plugin_grants VALUES ('acme','kb',1,$1),('acme','wiki',1,$2)", [
      grant("pending"),
      { ...grant("failed", "no such image"), serverId: "wiki" }
    ])
    expect(await p.run(testTenant(acme, { waitMs: 200, everyMs: 50 }))).toEqual([
      { what: "tool server kb", problem: "it is not installed: is the installer at work here?" },
      { what: "tool server wiki", problem: "no such image" },
      { what: "job sums", problem: "it does not end" }
    ])
  })
})

describe("the switch", () => {
  const to = "https://own.example"
  it("starts the tenant there as it was, and leaves the way back for as long as nothing was erased", async () => {
    const [from, there] = await Promise.all([place(), place()])
    await from.working()
    await from.run(from.controller.setSchedulePaused("hourly" as never, acme, true, "by mia"))
    await from.run(pauseTenant(acme))
    const { tables } = await there.run(takeTenant(there.db, acme, fileOf(await lines(from))))
    await there.run(there.store.announceAgent(clerk, {}))
    await from.run(letTenantGo(from.db, acme, to, tables))
    await from.run(letTenantGo(from.db, acme, to, tables)) // done again, after an answer that was lost
    await there.run(openTenant(acme, false))
    await there.run(openTenant(acme, false))
    expect((await there.probe.schedules()).map((s) => [s.jobId, s.paused])).toEqual([
      ["hourly", true],
      ["nightly", false]
    ])
    expect(await from.probe.schedules()).toEqual([])

    // The other installation is lost, with what was done there: the operator may say that it works here again.
    await from.run(openTenant(acme, true))
    expect((await from.probe.schedules()).map((s) => [s.jobId, s.paused])).toEqual([
      ["hourly", true],
      ["nightly", false]
    ])
  })

  it("erases only once the tenant's tool servers are gone, and then there is no way back", async () => {
    const [from, there] = await Promise.all([place(), place()])
    await from.working()
    await from.run(pauseTenant(acme))
    const { tables } = await there.run(takeTenant(there.db, acme, fileOf(await lines(from))))
    await from.run(letTenantGo(from.db, acme, to, tables))
    const kb = { revision: 1, phase: "ready" as const, steps: [] }
    await from.run(from.store.putToolHost({ tenant: acme, host: "host-a", servers: { kb } }))
    await expect(from.run(eraseLeftTenant(from.db, acme, false))).rejects.toThrow(
      "the installer has not removed kb yet"
    )
    expect((await from.run(eraseLeftTenant(from.db, acme, true)))?.job_admissions?.rows).toBe(2)
    expect(await from.run(eraseLeftTenant(from.db, acme, true))).toBeUndefined()
    await expect(from.run(openTenant(acme, true))).rejects.toThrow("its data was erased here")
    await expect(there.run(eraseLeftTenant(there.db, acme, true))).rejects.toThrow("acme has not moved away from here")
  })
})

describe("the operator's command", () => {
  let folder: string
  beforeAll(async () => void (folder = await mkdtemp(join(tmpdir(), "move-"))))
  afterAll(() => rm(folder, { recursive: true, force: true }))

  it("takes a tenant from one installation to another, step by step", async () => {
    const [from, to] = await Promise.all([place({ jobs: [] }), place({ jobs: [] })])
    await writeFile(join(folder, "scopes.json"), JSON.stringify(scopes))
    const command = (p: Place, ...args: string[]) =>
      new Promise<{ code: number; out: string; err: string }>((resolve) => {
        execFile(process.execPath, ["--import", "tsx", "src/edge/move/main.ts", ...args], {
          env: {
            PATH: process.env.PATH,
            DATABASE_URL: p.url,
            TEMPORAL_ADDRESS: inject("temporalAddress"),
            TEMPORAL_NAMESPACE: p.probe.client.options.namespace,
            SCOPES_FILE: join(folder, "scopes.json")
          }
        }, (e, out, err) => resolve({ code: Number(e?.code ?? 0), out, err }))
      })
    await from.pool.query("INSERT INTO tenant_settings VALUES ('acme', false, 77, true)")

    expect(await command(from, "survey", "acme", folder)).toMatchObject({
      code: 0,
      out: expect.stringContaining("acme: ")
    })
    expect(await readFile(join(folder, "acme.survey.json"), "utf8")).not.toContain("\"k\"")
    const plan = await command(to, "plan", "acme", folder)
    expect(plan).toMatchObject({ code: 0, out: expect.stringContaining("acme can come here") })
    expect((await command(to, "key", "acme", folder)).code).toBe(0)
    const early = await command(from, "export", "acme", folder)
    expect(early).toMatchObject({ code: 1, err: expect.stringContaining("acme is not paused") })
    await from.run(pauseTenant(acme)) // the command itself waits 15 s to be sure: the installation test does that

    expect(await command(from, "export", "acme", folder)).toMatchObject({
      code: 0,
      out: expect.stringContaining("read 0 runs")
    })
    expect(await command(to, "import", "acme", folder)).toMatchObject({
      code: 0,
      out: expect.stringContaining("wrote 0 runs")
    })
    // Neither the data nor its key stays behind.
    expect((await readdir(folder)).filter((f) => f.startsWith("acme.")).sort()).toEqual([
      "acme.key.pub",
      "acme.survey.json",
      "acme.written.json"
    ])
    expect(await command(to, "test", "acme", "1")).toMatchObject({
      code: 0,
      out: "no job has a test, and there is no tool server to install\n"
    })
    expect(await command(from, "leave", "acme", folder, "own.example")).toMatchObject({ code: 2 })
    expect(await command(from, "leave", "acme", folder, "https://own.example/")).toMatchObject({ code: 0 })
    expect(await command(to, "open", "acme")).toMatchObject({ code: 0, out: "acme works here\n" })
    expect(await move(from)).toMatchObject({ state: "moved", to: "https://own.example" })
    expect(await move(to)).toBeUndefined()
    expect((await to.run(to.store.getSettings(acme))).amountCap).toBe(77)
    expect(await command(from, "erase", "acme")).toMatchObject({
      code: 0,
      out: expect.stringMatching(/^deleted 0 runs/)
    })
    expect(await command(from, "erase", "acme")).toMatchObject({ code: 0, out: "acme was erased before\n" })
    const wrong = [
      [],
      ["plan"],
      ["fly", "acme"],
      ["pause", "acme", "soon"],
      ["open", "acme", "--now"],
      ["survey", "../x", folder]
    ]
    expect(await Promise.all(wrong.map(async (args) => (await command(from, ...args)).code))).toEqual(
      wrong.map(() => 2)
    )
  }, 120_000)
})
