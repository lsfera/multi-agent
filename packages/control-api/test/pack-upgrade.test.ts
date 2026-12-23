// Upgrading an installed agent pack, changing its settings and removing it (docs/agent-packs-plan.md): what is the same
// stays as it is and stays admitted, what something else needs is not taken away, and all of it is one write. On a real
// Postgres and Temporal.
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { DefinitionsView, IntegrationsView, JobView, PackPlan, RunStatus } from "@agent-platform/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { Store } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import type { Pack, PackContent } from "../src/domain/packs"
import { ChangeHub } from "../src/edge/events"
import { address, packs, setupWith } from "./support/packs"
import { freshTemporal } from "./support/temporal"

const acme = tenantId("acme")
const desk = packs.list().find((p) => p.id === "parcel-desk")!
const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect)

/** The pack as its author might change it. */
const next = (change: (content: PackContent) => Partial<PackContent>, from: Pack = desk): Pack => {
  const { hash: _, ...content } = from
  const changed = { ...content, version: "2.0.0", ...change(content) }
  return { ...changed, hash: canonicalHash(changed) }
}
const later = (job: string, over: object) => (c: PackContent) => ({
  jobs: c.jobs.map((j) => j.id === job ? { ...j, ...over } : j)
})

/** An API whose packs in git can change under it, as after a deployment. Each has a Temporal namespace of its own. */
const start = async (over?: (store: Store) => Partial<Store>, changes?: ChangeHub) => {
  const temporal = await freshTemporal()
  let inGit: readonly Pack[] = [desk]
  const t = await setupWith(temporal.controller)({
    packs: { list: () => inGit },
    ...(over ? { over } : {}),
    ...(changes ? { changes } : {})
  })
  const view = async () => ({
    ...await t.ok("GET", "/api/definitions", "carol") as DefinitionsView,
    ...await t.ok("GET", "/api/integrations", "carol") as IntegrationsView
  })
  const jobs = async () => await t.ok("GET", "/api/jobs", "mia") as JobView[]
  /** What a worker reports once it serves every agent as it is saved now. */
  const serve = async () => {
    const { agents, integrations, skills } = await view()
    for (const { spec, version } of agents) {
      const sources = [
        ...integrations.filter((i) => i.tools.some((x) => spec.tools.includes(x.name))).map((i) => [i.id, i.version]),
        ...skills.filter((s) => spec.skills?.includes(s.id)).map((s) => [`skill:${s.id}`, s.version])
      ]
      const response = await t.app.request("/internal/agents", {
        method: "POST",
        headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
        body: JSON.stringify({
          tenant: "acme",
          id: spec.id,
          name: spec.name,
          description: spec.description,
          riskTier: spec.riskTier,
          specHash: version,
          source: "console",
          integrations: Object.fromEntries(sources),
          tools: spec.tools.map((name) => ({
            name,
            description: name,
            sideEffect: "read",
            classification: "internal",
            capability: "parcels.read"
          })),
          ...(spec.skills ? { skills: spec.skills } : {}),
          ...(spec.team ? { team: spec.team } : {}),
          limits: spec.limits
        })
      })
      expect(response.status).toBe(200)
    }
  }
  const admit = async (id: string) => {
    const job = (await jobs()).find((j) => j.id === id)!
    await t.ok("POST", `/api/jobs/${id}/admit`, "mia", {
      release: job.release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
  }
  const statuses = async () => Object.fromEntries((await jobs()).map((j) => [j.id, j.admission.status]))
  const schedules = async () => (await temporal.probe.schedules()).map((s) => s.jobId as string)
  const underWay = (id: string, agentId: string, over: { status?: RunStatus; parent?: string; tenant?: string } = {}) =>
    run(t.store.upsertRun({
      id: runId(id),
      tenant: tenantId(over.tenant ?? "acme"),
      agentId,
      status: over.status ?? "running",
      startedAt: "2026-12-23T10:00:00.000Z",
      requester: "bob",
      summary: {},
      ...(over.parent ? { parent: runId(over.parent) } : {})
    }))
  const saved = async () => ({
    installs: await run(t.store.listPackInstalls(acme)),
    integrations: await run(t.store.listIntegrations(acme)),
    skills: await run(t.store.listSkillDefinitions(acme)),
    agents: await run(t.store.listAgentDefinitions(acme)),
    jobs: await run(t.store.listJobDefinitions(acme))
  })
  const audited = async () =>
    (await run(t.store.listAudit(runId("-")))).filter((e) => e.step === "pack").map((e) => e.outcome)
  const removal = async (user = "carol") => await t.ok("POST", "/api/packs/parcel-desk/remove/plan", user) as PackPlan
  return {
    ...t,
    jobs,
    serve,
    admit,
    statuses,
    schedules,
    underWay,
    saved,
    audited,
    removal,
    remove: async () => t.call("POST", "/api/packs/parcel-desk/remove", "carol", { plan: (await removal()).hash }),
    release: (...now: readonly Pack[]) => void (inGit = now)
  }
}
type Started = Awaited<ReturnType<typeof start>>
const changes = (p: PackPlan) => p.parts.filter((x) => x.change !== "same").map((x) => `${x.change} ${x.kind} ${x.id}`)
const LATE = "acme-late-parcels"
const LOST = "acme-parcel-lost"
/** Installed, served and admitted: how a pack is once people have done their part. */
const running = async (t: Started) => {
  expect((await t.install("parcel-desk", { address })).status).toBe(200)
  await t.serve()
  await t.admit(LATE)
  await t.admit(LOST)
  expect(await t.statuses()).toEqual({ [LATE]: "admitted", [LOST]: "admitted" })
  expect(await t.schedules()).toEqual([LATE])
}

describe("upgrading a pack", () => {
  it("leaves alone what is the same: its job stays admitted, and only the changed one waits for a manager", async () => {
    const t = await start()
    await running(t)
    const before = await t.saved()
    const second = next(later("late-parcels", { name: "Refund very late parcels" }))
    t.release(second)

    const plan = await t.plan("parcel-desk", { address })
    expect(plan.installed).toEqual({ version: "1.0.0", hash: desk.hash, origin: "git" })
    expect(plan.pack).toMatchObject({ version: "2.0.0", hash: second.hash })
    expect(plan.blockers).toEqual([])
    expect(changes(plan)).toEqual([`change job ${LATE}`])
    expect(plan.interrupts).toEqual({ admissions: [LATE], runs: 0 })
    expect(plan.todo).toEqual([{ kind: "admit_job", reason: `a manager admits ${LATE} before it runs`, jobs: [LATE] }])
    await t.ok("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan: plan.hash })

    expect(await t.statuses()).toEqual({ [LATE]: "stale", [LOST]: "admitted" })
    expect(await t.schedules()).toEqual([])
    const after = await t.saved()
    // Not written again: not even who made them, and when.
    expect({ ...after, installs: [], jobs: after.jobs.filter((j) => j.id === LOST) })
      .toEqual({ ...before, installs: [], jobs: before.jobs.filter((j) => j.id === LOST) })
    const [was] = before.jobs, [is] = after.jobs
    expect(is).toEqual({
      ...was,
      job: { ...was!.job, name: "Refund very late parcels" },
      updatedBy: "carol",
      updatedAt: expect.any(String)
    })
    expect(after.installs).toMatchObject([{ version: "2.0.0", hash: second.hash, settings: { address } }])
    expect(after.installs[0]!.parts).toEqual(plan.parts.map(({ id, kind, version }) => ({ kind, id, version })))
    expect((await t.audited()).at(-1)).toBe(
      `acme pack parcel-desk upgraded from git (${desk.hash} to ${second.hash}: change job ${LATE}) by carol`
    )
    await t.admit(LATE)
    expect(await t.schedules()).toEqual([LATE])
  })

  it("adds and takes away parts, and what belonged only to those", async () => {
    const t = await start()
    await running(t)
    await run(t.store.saveAgentTest({
      tenant: acme,
      agentId: "parcel-payer",
      id: "t1",
      version: "sha256:t",
      createdBy: "carol",
      createdAt: "2026-12-23T10:00:00.000Z"
    }))
    const [rules] = desk.skills
    t.release(next((c) => ({
      skills: [{ ...rules!, id: "late-rules", description: "What late means." }],
      agents: c.agents.filter((a) => a.id !== "parcel-payer").map((a) =>
        a.id === "parcel-lead" ? { ...a, team: ["parcel-reader"], skills: ["late-rules"] } : a
      ),
      jobs: c.jobs.filter((j) => j.id !== "parcel-lost")
    })))
    const plan = await t.plan("parcel-desk", { address })
    expect(plan.blockers).toEqual([])
    expect(changes(plan)).toEqual([
      "add skill late-rules",
      "change agent parcel-lead",
      "remove skill postage-rules",
      "remove agent parcel-payer",
      `remove job ${LOST}`
    ])
    expect(plan.interrupts.admissions).toEqual([LATE, LOST])
    expect((await t.install("parcel-desk", { address })).status).toBe(200)

    const { agents, installs, jobs, skills } = await t.saved()
    expect([...skills, ...agents, ...jobs].map((x) => x.id as string))
      .toEqual(["late-rules", "parcel-lead", "parcel-reader", LATE])
    expect(installs[0]!.parts.map((p) => p.id))
      .toEqual(["parcels", "late-rules", "parcel-reader", "parcel-lead", LATE])
    expect((await run(t.store.listAgents(acme))).map((a) => a.id)).toEqual(["parcel-lead", "parcel-reader"])
    expect(await run(t.store.listAgentTests(acme, "parcel-payer"))).toEqual([])
    expect((await run(t.store.listAdmissions(acme))).map((a) => a.jobId)).toEqual([LATE])
    // What was, can still be read back.
    const gone = plan.parts.find((p) => p.id === "parcel-payer")!
    expect(await t.ok("GET", `/api/definitions/versions/agent/${gone.version}`, "carol")).toMatchObject({
      name: "parcel-payer"
    })
  })

  it("says what each agent and skill is told now, where that changes", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    t.release(next((c) => ({ skills: c.skills.map((s) => ({ ...s, text: "Refund nothing." })) })))
    const { texts } = await t.plan("parcel-desk", { address })
    expect(texts.find((x) => x.id === "postage-rules")).toMatchObject({
      text: "Refund nothing.",
      was: desk.skills[0]!.text
    })
    expect(texts.filter((x) => "was" in x)).toHaveLength(1)
  })

  it("says how many runs under way it stops, which does not make the preview another one", async () => {
    const t = await start()
    await t.addApi("ledger", "listEntries")
    const reader = desk.agents.find((a) => a.id === "parcel-reader")!
    await t.ok("POST", "/api/definitions/agents", "carol", { ...reader, id: "books", tools: ["ledger.listEntries"] })
    await running(t)
    t.release(next((c) => ({ skills: c.skills.map((s) => ({ ...s, text: "Refund nothing." })) })))
    const { hash } = await t.plan("parcel-desk", { address })
    await t.underWay("r1", "parcel-lead") // its payer reads the skill
    await t.underWay("r1.1.1", "parcel-payer", { parent: "r1" }) // part of r1
    await t.underWay("r2", "parcel-lead", { status: "succeeded" })
    await t.underWay("r3", "parcel-reader") // reads no skill
    await t.underWay("r4", "books")
    await t.underWay("r5", "parcel-lead", { tenant: "globex" })
    const plan = await t.plan("parcel-desk", { address })
    expect(plan.interrupts).toEqual({ admissions: [LATE, LOST], runs: 1 })
    expect(plan.hash).toBe(hash)
    await t.ok("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan: hash })
  })

  it("leaves the earlier version whole when the last part cannot be written", async () => {
    const t = await start()
    await running(t)
    const before = await t.saved()
    t.release(next((c) => ({
      skills: c.skills.map((s) => ({ ...s, text: "Refund nothing." })),
      ...later("parcel-lost", { name: "Lost" })(c)
    })))
    await t.pool.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id = '${LOST}' THEN RAISE EXCEPTION 'no more'; END IF; RETURN NEW; END $$`)
    await t.pool.query("CREATE TRIGGER refuse BEFORE UPDATE ON job_definitions FOR EACH ROW EXECUTE FUNCTION refuse()")
    expect((await t.install("parcel-desk", { address })).status).toBe(500)
    expect(await t.saved()).toEqual(before)
    expect(await t.statuses()).toEqual({ [LATE]: "admitted", [LOST]: "admitted" })
    expect(await t.audited()).toHaveLength(1)
    await t.pool.query("DROP TRIGGER refuse ON job_definitions")
    expect((await t.install("parcel-desk", { address })).status).toBe(200)
  })

  it("is done once when asked twice at the same moment, and not over what came between", async () => {
    let meanwhile: Effect.Effect<unknown, unknown> = Effect.void
    const t = await start((store) => ({
      installPack: (w) => Effect.andThen(Effect.orDie(meanwhile), store.installPack(w))
    }))
    await t.install("parcel-desk", { address })
    t.release(next(later("late-parcels", { name: "Two" })))
    const { hash: plan } = await t.plan("parcel-desk", { address })
    const install = () => t.call("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan })
    expect((await Promise.all([install(), install()])).map((r) => r.status).sort()).toEqual([200, 409])

    // Detached between the check and the write: its parts are nobody's now, and are left as they are.
    t.release(next(later("late-parcels", { name: "Three" })))
    const third = await t.plan("parcel-desk", { address })
    meanwhile = t.store.detachPack(acme, "parcel-desk", {
      runId: "-",
      ts: "2026-12-23T10:00:00.000Z",
      step: "pack",
      outcome: "detached"
    })
    const refused = await t.call("POST", "/api/packs/parcel-desk/install", "carol", {
      settings: { address },
      plan: third.hash
    })
    expect(await t.reason(refused)).toEqual([409, "something changed since the preview: read it again"])
    const { installs, jobs } = await t.saved()
    expect(installs).toEqual([])
    expect(jobs.map((j) => j.job.name)).toEqual(["Two", "A parcel was lost"])
  })

  it("does not take the place of a definition that is not its own", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    const [rules] = desk.skills
    await t.ok("POST", "/api/definitions/skills", "carol", { id: "late-rules", description: "Mine", text: "Mine." })
    t.release(next((c) => ({ skills: [...c.skills, { ...rules!, id: "late-rules" }] })))
    expect((await t.plan("parcel-desk", { address })).blockers).toMatchObject([
      { kind: "id_taken", reason: "a skill with this id already exists", parts: [{ kind: "skill", id: "late-rules" }] }
    ])
    expect((await t.install("parcel-desk", { address })).status).toBe(409)
  })
})

describe("changing the settings of a pack", () => {
  it("changes only the parts they are in", async () => {
    const t = await start()
    await running(t)
    const same = await t.plan("parcel-desk", { address })
    expect(same.blockers.map((b) => b.reason)).toEqual(["this pack is installed, with these settings"])
    expect(changes(same)).toEqual([])
    const plan = await t.plan("parcel-desk", { address, days: 9 })
    expect(plan.blockers).toEqual([])
    expect(changes(plan)).toEqual([`change job ${LATE}`])
    expect(plan.interrupts).toEqual({ admissions: [LATE], runs: 0 })
    expect((await t.install("parcel-desk", { address, days: 9 })).status).toBe(200)
    expect(await t.statuses()).toEqual({ [LATE]: "stale", [LOST]: "admitted" })
    expect((await t.saved()).jobs[0]!.job.input).toEqual({ days: 9 })
    expect((await t.saved()).installs[0]!.settings).toEqual({ address, days: 9 })
    expect((await t.audited()).at(-1)).toBe(
      `acme pack parcel-desk settings changed (${desk.hash}: change job ${LATE}) by carol`
    )
    // Another address changes the API, and so every job whose agents call it.
    const moved = await t.plan("parcel-desk", { address: `${address}/new`, days: 9 })
    expect(changes(moved)).toEqual(["change integration parcels"])
    expect(moved.interrupts.admissions).toEqual([LOST]) // the other waits for a manager already
    expect((await t.install("parcel-desk", { address: `${address}/new`, days: 9 })).status).toBe(200)
    expect((await t.saved()).integrations).toMatchObject([{ baseUrl: `${address}/new`, createdBy: "carol" }])
  })
})

describe("what something else needs of a pack", () => {
  /** An agent and a job of the tenant's own that use parts of the pack. */
  const depending = async (t: Started) => {
    const reader = desk.agents.find((a) => a.id === "parcel-reader")!
    await t.ok("POST", "/api/definitions/agents", "carol", {
      ...reader,
      id: "auditor",
      tools: ["parcels.getParcel"],
      skills: ["postage-rules"]
    })
    await t.ok("POST", "/api/definitions/agents", "carol", {
      ...reader,
      id: "boss",
      tools: [],
      team: ["parcel-reader"]
    })
    await t.ok("POST", "/api/definitions/jobs", "carol", {
      id: "my-late",
      name: "Mine",
      agentId: "parcel-lead",
      input: {},
      manual: true
    })
  }

  it("is not taken away by an upgrade, and what it changes for others is said", async () => {
    const t = await start()
    await running(t)
    await depending(t)
    await t.serve()
    await t.admit("my-late")
    const operations = (keep: readonly string[]) => (c: PackContent) => ({
      integrations: c.integrations.map((i) => ({ ...i, operations: i.operations.filter((o) => keep.includes(o.id)) })),
      agents: c.agents.map((a) => a.id === "parcel-reader" ? { ...a, tools: ["parcels.listLate"] } : a)
    })
    t.release(next(operations(["listLate", "refundPostage"])))
    const blocked = await t.plan("parcel-desk", { address })
    expect(blocked.blockers).toEqual([{
      kind: "in_use",
      reason: "agent auditor would no longer work: tool parcels.getParcel is not in the catalog",
      parts: [],
      solvedBy: "tenant_admin"
    }])
    expect((await t.install("parcel-desk", { address })).status).toBe(409)
    // One that only changes a part is fine, and the tenant's own job is named among those to admit again.
    t.release(next(operations(["listLate", "getParcel", "refundPostage"])))
    const plan = await t.plan("parcel-desk", { address })
    expect(plan.blockers).toEqual([])
    expect(changes(plan)).toEqual(["change agent parcel-reader"])
    expect(plan.interrupts.admissions.sort()).toEqual([LATE, LOST, "my-late"].sort())
  })

  it("keeps the pack from being removed, each named, until it is gone", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    await depending(t)
    const { blockers } = await t.removal()
    expect(blockers.map((b) => b.reason)).toEqual([
      "agent auditor would no longer work: postage-rules is not one of this tenant's skills",
      "agent auditor would no longer work: tool parcels.getParcel is not in the catalog",
      expect.stringMatching(/^agent boss would no longer work: parcel-reader /),
      "job my-late would no longer work: there is no agent parcel-lead"
    ])
    const before = await t.saved()
    expect((await t.reason(await t.remove()))[1]).toBe(
      "this cannot be removed yet: agent auditor would no longer work: postage-rules is not one of this tenant's skills"
    )
    expect(await t.saved()).toEqual(before)
    await t.ok("DELETE", "/api/definitions/jobs/my-late", "carol")
    for (const id of ["boss", "auditor"]) await t.ok("DELETE", `/api/definitions/agents/${id}`, "carol")
    expect((await t.removal()).blockers).toEqual([])
    expect((await t.remove()).status).toBe(200)
  })

  it("counts an agent in git that uses the pack's API or skill", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    await run(t.store.upsertAgent({
      id: "in-git",
      tenant: acme,
      name: "In git",
      description: "",
      riskTier: "standard",
      capabilities: [],
      tools: [{
        name: "parcels.listLate",
        description: "",
        sideEffect: "read",
        classification: "internal",
        capability: "parcels.read"
      }],
      skills: ["postage-rules"],
      limits: { maxSteps: 1, approvalTimeoutMs: 1 }
    }))
    expect((await t.removal()).blockers.map((b) => [b.reason, b.solvedBy])).toEqual([
      ["agent in-git, in git, would no longer work: tool parcels.listLate is not in the catalog", "platform"],
      ["agent in-git, in git, would no longer work: postage-rules is not one of this tenant's skills", "platform"]
    ])
  })
})

describe("settings chosen over what is no longer so", () => {
  it("are not previewed, so that what someone else chose since is not undone", async () => {
    const t = await start()
    const over = async () => (await t.list()).installed[0]?.installedAt ?? null
    const plan = async (seen: string | null) =>
      t.reason(
        await t.call("POST", "/api/packs/parcel-desk/plan", "carol", { settings: { address }, over: seen })
      )
    const stale = [
      409,
      "someone installed, changed or removed this pack since you opened it: close this and open it again"
    ]
    const nobody = await over()
    expect(nobody).toBeNull()
    expect((await plan(nobody))[0]).toBe(200)
    await t.install("parcel-desk", { address })
    expect(await plan(nobody)).toEqual(stale)
    const first = await over()
    expect((await plan(first))[0]).toBe(200)
    await t.install("parcel-desk", { address, days: 9 })
    expect(await plan(first)).toEqual(stale)
    const second = await over()
    await t.remove()
    expect(await plan(second)).toEqual(stale)
    expect((await t.call("POST", "/api/packs/parcel-desk/plan", "carol", { settings: {}, over: 7 })).status).toBe(400)
  })
})

describe("removing a pack", () => {
  it("does not take a part from under what is being made with it by hand", async () => {
    let meanwhile: Effect.Effect<void> = Effect.void
    const t = await start((store) => ({
      removePack: (...a) => Effect.andThen(meanwhile, store.removePack(...a))
    }))
    await t.install("parcel-desk", { address })
    const { skills: _, ...reader } = desk.agents.find((a) => a.id === "parcel-reader")!
    // Asked for once the removal has been checked, and before it is written.
    let made: Promise<Response> | undefined
    meanwhile = Effect.andThen(
      Effect.sync(() => {
        made = Promise.resolve(
          t.call("POST", "/api/definitions/agents", "carol", { ...reader, id: "late" })
        )
      }),
      Effect.sleep("500 millis")
    )
    expect((await t.remove()).status).toBe(200)
    expect(await t.reason((await made)!)).toEqual([
      400,
      expect.stringMatching(/^tool parcels\.\w+ is not in the catalog$/)
    ])
    expect((await t.saved()).agents).toEqual([])
  })

  it("takes away every part and what belonged to it, and it can be installed again", async () => {
    const changed = new ChangeHub()
    const heard = new Set<string>()
    changed.subscribe(acme, (topic) => heard.add(topic))
    const t = await start(undefined, changed)
    await t.addApi("ledger", "listEntries") // not of the pack
    await running(t)
    await t.underWay("r1", "parcel-lead")
    const plan = await t.removal()
    expect(plan).toMatchObject({
      pack: { id: "parcel-desk", version: "1.0.0" },
      blockers: [],
      todo: [],
      texts: [],
      interrupts: { admissions: [LATE, LOST], runs: 1 }
    })
    expect(changes(plan)).toEqual([
      "remove integration parcels",
      "remove skill postage-rules",
      "remove agent parcel-payer",
      "remove agent parcel-reader",
      "remove agent parcel-lead",
      `remove job ${LATE}`,
      `remove job ${LOST}`
    ])
    const versions = (await t.rows()).definition_versions
    heard.clear()
    await t.ok("POST", "/api/packs/parcel-desk/remove", "carol", { plan: plan.hash })
    expect([...heard].sort()).toEqual(["agents", "integrations", "jobs", "packs"])
    const left = await t.saved()
    expect({ ...left, integrations: left.integrations.map((i) => i.id) })
      .toEqual({ installs: [], integrations: ["ledger"], skills: [], agents: [], jobs: [] })
    expect(await run(t.store.listAgents(acme))).toEqual([])
    expect(await run(t.store.listAdmissions(acme))).toEqual([])
    expect(await t.schedules()).toEqual([])
    expect((await t.rows()).definition_versions).toBe(versions)
    expect((await run(t.store.getRun(runId("r1"))))?.status).toBe("running")
    expect((await t.audited()).at(-1)).toMatch(
      /^acme pack parcel-desk removed \(sha256:.*: remove integration parcels, /
    )
    expect((await t.call("POST", "/api/packs/parcel-desk/remove/plan", "carol")).status).toBe(404)

    expect((await t.install("parcel-desk", { address })).status).toBe(200)
    expect(await t.statuses()).toEqual({ [LATE]: "not_admitted", [LOST]: "not_admitted" })
  })

  it("removes only what was read", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    const { hash: plan } = await t.removal()
    const remove = async (body: unknown) =>
      t.reason(await t.call("POST", "/api/packs/parcel-desk/remove", "carol", body))
    expect((await remove({}))[0]).toBe(400)
    await t.install("parcel-desk", { address, days: 9 })
    expect(await remove({ plan })).toEqual([409, "something changed since the preview: read it again"])
    expect((await t.saved()).installs).toHaveLength(1)
    // It can go when nobody offers it any more, too.
    t.release()
    expect((await t.call("POST", "/api/packs/parcel-desk/plan", "carol", { settings: { address } })).status).toBe(404)
    expect((await t.remove()).status).toBe(200)
  })

  it("is for a tenant admin of the tenant that has it", async () => {
    const t = await start()
    await t.install("parcel-desk", { address })
    const { hash: plan } = await t.removal()
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.call("POST", "/api/packs/parcel-desk/remove/plan", user)).status, user).toBe(403)
      expect((await t.call("POST", "/api/packs/parcel-desk/remove", user, { plan })).status, user).toBe(403)
    }
    expect((await t.call("POST", "/api/packs/parcel-desk/remove", "zed", { plan })).status).toBe(404)
    expect(await run(t.store.listJobDefinitions(acme))).toHaveLength(2)
  })
})
