// Installing an agent pack (docs/agent-packs-plan.md): all of it or nothing, exactly what was previewed, and its parts
// locked until it is detached. On a real Postgres and Temporal.
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { DefinitionsView, IntegrationsView, JobView } from "@agent-platform/contracts"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { PackCatalog } from "../src"
import { Unavailable } from "../src/domain/errors"
import { jobId, runId, tenantId } from "../src/domain/ids"
import type { PackContent } from "../src/domain/packs"
import { ChangeHub } from "../src/edge/events"
import { address, packs, setupWith } from "./support/packs"
import { freshTemporal } from "./support/temporal"

const temporal = await freshTemporal()
const setup = setupWith(temporal.controller)
type Api = Awaited<ReturnType<typeof setup>>
const acme = tenantId("acme")
const desk = packs.list().find((p) => p.id === "parcel-desk")!

/** The test pack, as if its author had written something else in it. */
const altered = (change: (content: PackContent) => Partial<PackContent>) => {
  const { hash: _, ...content } = desk
  const next = { ...content, ...change(content) }
  return { ...next, hash: canonicalHash(next) }
}

/** What the console shows of the parts a tenant has. */
const parts = async (t: Api, user = "carol") => {
  const made = await t.ok("GET", "/api/definitions", user) as {
    agents: Array<{ id: string; version: string }>
    skills: Array<{ id: string; version: string }>
  }
  const apis = await t.ok("GET", "/api/integrations", user) as { integrations: Array<{ id: string; version: string }> }
  const jobs = await Effect.runPromise(t.store.listJobDefinitions(user === "zed" ? tenantId("globex") : acme))
  return {
    integration: apis.integrations.map((x) => x.id),
    skill: made.skills.map((x) => x.id),
    agent: made.agents.map((x) => x.id),
    job: jobs.map((x) => x.id as string)
  }
}
const whole = {
  integration: ["parcels"],
  skill: ["postage-rules"],
  agent: ["parcel-lead", "parcel-payer", "parcel-reader"],
  job: ["acme-late-parcels", "acme-parcel-lost"]
}
const nothing = { integration: [], skill: [], agent: [], job: [] }
const audited = async (t: Api) =>
  (await Effect.runPromise(t.store.listAudit(runId("-")))).filter((e) => e.step === "pack").map((e) => e.outcome)
const versionsApart = ({ definition_versions: _, ...rows }: Record<string, number>) => rows

describe("installing a pack", () => {
  it("adds every part as previewed, records it, and runs nothing until a manager admits a job", async () => {
    const t = await setup()
    const settings = { address, days: 6 }
    const plan = await t.plan("parcel-desk", settings)
    const before = [await temporal.probe.schedules(), await temporal.probe.started()]
    await t.ok("POST", "/api/packs/parcel-desk/install", "carol", { settings, plan: plan.hash })

    expect(await parts(t)).toEqual(whole)
    const seen = await t.list("mia")
    expect(seen.installed).toEqual([{
      tenant: "acme",
      packId: "parcel-desk",
      title: "Parcel desk",
      version: "1.0.0",
      hash: desk.hash,
      origin: "git",
      settings,
      parts: plan.parts.map(({ id, kind, version }) => ({ id, kind, version })),
      installedBy: "carol",
      installedAt: expect.any(String),
      // What the preview said is left is still left.
      todo: plan.todo
    }])
    expect(plan.todo.map((x) => x.kind)).toEqual(["admit_job", "admit_job"])
    // What was chosen is in the parts themselves, and each part is the version the preview said.
    const [late] = await Effect.runPromise(t.store.listJobDefinitions(acme))
    expect(late!.job).toMatchObject({ id: "acme-late-parcels", tenant: "acme", input: { days: 6 } })
    expect((await Effect.runPromise(t.store.listIntegrations(acme)))[0]!.baseUrl).toBe(address)
    for (const p of [...plan.parts, { kind: "pack", version: desk.hash }]) {
      expect(await t.ok("GET", `/api/definitions/versions/${p.kind}/${p.version}`, "carol")).toMatchObject({
        kind: p.kind,
        hash: p.version,
        createdBy: "carol"
      })
    }
    expect(await audited(t)).toEqual([
      `acme pack parcel-desk installed from git (${desk.hash}: ${
        plan.parts.map((p) => `${p.kind} ${p.id}`).join(", ")
      }) by carol`
    ])

    const jobs = await t.ok("GET", "/api/jobs", "mia") as Array<{ id: string; admission: { status: string } }>
    expect(jobs.map((j) => `${j.id} ${j.admission.status}`)).toEqual(whole.job.map((id) => `${id} not_admitted`))
    expect((await t.call("POST", "/api/jobs/acme-late-parcels/run", "bob", {})).status).toBe(403)
    expect([await temporal.probe.schedules(), await temporal.probe.started()]).toEqual(before)
  })

  it("is one tenant's: another neither sees it nor is kept from its own", async () => {
    const t = await setup()
    expect((await t.install("parcel-desk", { address })).status).toBe(200)
    expect((await t.list("zed")).installed).toEqual([])
    expect(await parts(t, "zed")).toEqual(nothing)
    expect((await t.plan("parcel-desk", { address }, "zed")).blockers.map((b) => b.kind)).not.toContain("id_taken")
    expect((await t.call("POST", "/api/packs/parcel-desk/detach", "zed")).status).toBe(404)
    expect((await t.list()).installed).toHaveLength(1)
  })

  it("leaves nothing behind when the last part cannot be written", async () => {
    const t = await setup()
    const { hash: plan } = await t.plan("parcel-desk", { address })
    const before = await t.rows()
    // The database itself refuses the second job, after every other part was written.
    await t.pool.query(`CREATE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.id = 'acme-parcel-lost' THEN RAISE EXCEPTION 'no more'; END IF; RETURN NEW; END $$`)
    await t.pool.query("CREATE TRIGGER refuse BEFORE INSERT ON job_definitions FOR EACH ROW EXECUTE FUNCTION refuse()")
    const install = () => t.call("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan })
    expect((await install()).status).toBe(500)
    expect(await parts(t)).toEqual(nothing)
    expect(versionsApart(await t.rows())).toEqual(versionsApart(before))
    expect(await audited(t)).toEqual([])

    await t.pool.query("DROP TRIGGER refuse ON job_definitions")
    expect((await install()).status).toBe(200) // the same preview still holds
    expect(await parts(t)).toEqual(whole)
  })

  it("leaves nothing of its own when an id is taken between the check and the write", async () => {
    let meanwhile = Effect.void as Effect.Effect<unknown, Unavailable>
    const t = await setup({
      over: (store) => ({ installPack: (w) => Effect.andThen(meanwhile, store.installPack(w)) })
    })
    const [reader] = desk.agents.filter((a) => a.id === "parcel-reader")
    const theirs = { tenant: acme, id: reader!.id, spec: reader!, createdBy: "zoe", createdAt: "2026-12-23T10:00:00Z" }
    meanwhile = t.store.insertAgentDefinition(theirs)
    expect(await t.reason(await t.install("parcel-desk", { address })))
      .toEqual([409, "an id was taken since the preview: read it again"])
    expect(await parts(t)).toEqual({ ...nothing, agent: ["parcel-reader"] })
    expect(await Effect.runPromise(t.store.listAgentDefinitions(acme))).toEqual([theirs])
    expect((await t.list()).installed).toEqual([])
  })

  it("refuses what is not what was read, and what cannot be installed", async () => {
    const t = await setup()
    const install = async (settings: object, plan?: string) =>
      t.reason(await t.call("POST", "/api/packs/parcel-desk/install", "carol", { settings, plan }))
    const changed = [409, "something changed since the preview: read it again"]
    const { hash } = await t.plan("parcel-desk", { address })
    const before = await t.rows()
    expect(await install({ address, days: 9 }, hash)).toEqual(changed) // other settings than those previewed
    expect(await install({ address }, "sha256:guess")).toEqual(changed)
    expect((await install({ address }))[0]).toBe(400) // no preview named
    expect((await t.call("POST", "/api/packs/absent/install", "carol", { settings: {}, plan: hash })).status).toBe(404)
    // One with something in the way, named as it is.
    const blocked = await t.plan("parcel-desk")
    expect(await install({}, blocked.hash))
      .toEqual([409, "this cannot be installed yet: give a value for: Address of the parcels API"])
    expect(await t.rows()).toEqual(before)

    await t.addApi("ledger", "listLate") // nothing the pack needs, so its preview is the same
    await t.addApi("parcels", "other") // its own id
    expect(await install({ address }, hash)).toEqual(changed)
    expect((await t.list()).installed).toEqual([])
  })

  it("says before the install that a setting's value could not be kept", async () => {
    const noted = altered((c) => ({
      jobs: c.jobs.map((j) => j.id === "late-parcels" ? { ...j, input: { ...j.input, note: "x" } } : j),
      settings: [...c.settings, { id: "note", label: "Note", kind: "input", job: "late-parcels", field: "note" }]
    }))
    const t = await setup({ packs: { list: () => [noted] } })
    for (const note of ["a\u0000b", "\ud800"]) {
      expect((await t.plan("parcel-desk", { address, note })).blockers).toMatchObject([
        { kind: "setting", setting: "note", reason: "the value holds a character that cannot be stored" }
      ])
      expect((await t.install("parcel-desk", { address, note })).status).toBe(409)
    }
    expect((await t.install("parcel-desk", { address, note: "Grüße 🎉" })).status).toBe(200)
  })

  it("installs once when asked twice at the same moment", async () => {
    const t = await setup()
    const { hash: plan } = await t.plan("parcel-desk", { address })
    const both = await Promise.all(
      [1, 2].map(() => t.call("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan }))
    )
    expect(both.map((r) => r.status).sort()).toEqual([200, 409])
    expect((await t.list()).installed).toHaveLength(1)
    expect(await audited(t)).toHaveLength(1)
    expect(await parts(t)).toEqual(whole)
    // The preview then says one thing, not that each of its own ids is taken.
    expect((await t.plan("parcel-desk", { address })).blockers.map((b) => b.reason)).toEqual([
      "this pack is installed, with these settings"
    ])
  })

  it("stands when Temporal is down, and the schedules are checked later", async () => {
    let down = false
    let checks = 0
    const t = await setup({
      controller: {
        ...temporal.controller,
        syncSchedules: (jobs) =>
          down
            ? Effect.fail(new Unavailable({ cause: "temporal is down" }))
            : Effect.andThen(Effect.sync(() => checks++), temporal.controller.syncSchedules(jobs))
      }
    })
    const announce = () =>
      t.app.request("/internal/agents", {
        method: "POST",
        headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
        body: JSON.stringify({
          id: "in-git",
          tenant: "acme",
          name: "In git",
          description: "",
          riskTier: "standard",
          capabilities: [],
          tools: [],
          limits: { maxSteps: 1, approvalTimeoutMs: 1 }
        })
      })
    expect((await announce()).status).toBe(200)
    down = true
    expect((await t.install("parcel-desk", { address })).status).toBe(200)
    expect(await parts(t)).toEqual(whole)
    down = false
    // A worker announces what it serves again and again. Nothing in it is new, so only what is owed makes a check.
    checks = 0
    expect((await announce()).status).toBe(200)
    expect(checks).toBe(1)
    await announce()
    expect(checks).toBe(1)
  })

  it("is said on the live stream, once it is there", async () => {
    const changes = new ChangeHub()
    const heard = new Set<string>()
    changes.subscribe(acme, (topic) => heard.add(topic))
    const t = await setup({ changes })
    expect(
      (await t.call("POST", "/api/packs/parcel-desk/install", "carol", { settings: { address }, plan: "x" })).status
    )
      .toBe(409)
    expect([...heard]).toEqual([])
    await t.install("parcel-desk", { address })
    expect([...heard].sort()).toEqual(["agents", "integrations", "jobs", "packs"])
    heard.clear()
    await t.ok("POST", "/api/packs/parcel-desk/detach", "carol")
    expect([...heard]).toEqual(["packs"])
  })

  it("is for a tenant admin only, as is detaching", async () => {
    const t = await setup()
    const { hash: plan } = await t.plan("parcel-desk", { address })
    for (const user of ["alice", "bob", "mia"]) {
      const body = { settings: { address }, plan }
      expect((await t.call("POST", "/api/packs/parcel-desk/install", user, body)).status, user).toBe(403)
    }
    expect((await t.install("parcel-desk", { address })).status).toBe(200)
    for (const user of ["alice", "bob", "mia"]) {
      expect((await t.call("POST", "/api/packs/parcel-desk/detach", user)).status, user).toBe(403)
    }
    expect((await t.list()).installed).toHaveLength(1)
  })
})

describe("what the console shows of an installed pack", () => {
  const views = async (t: Api, user = "carol") => {
    const { agents, skills } = await t.ok("GET", "/api/definitions", user) as DefinitionsView
    const { integrations } = await t.ok("GET", "/api/integrations", user) as IntegrationsView
    const jobs = await t.ok("GET", "/api/jobs", user) as JobView[]
    return { agents, skills, integrations, jobs }
  }

  it("says on each part which pack it belongs to, and that its job is not edited by hand", async () => {
    const t = await setup()
    await t.addApi("ledger", "listEntries")
    await t.ok("POST", "/api/definitions/agents", "carol", {
      ...desk.agents.find((a) => a.id === "parcel-reader"),
      id: "mine",
      tools: ["ledger.listEntries"]
    })
    await t.install("parcel-desk", { address })
    const pack = { id: "parcel-desk", title: "Parcel desk", origin: "git" }
    const { agents, integrations, jobs, skills } = await views(t)
    expect(agents.map((a) => [a.id, a.pack])).toEqual([
      ["mine", undefined],
      ...whole.agent.map((id) => [id, pack])
    ])
    expect(integrations.map((i) => [i.id, i.pack])).toEqual([["ledger", undefined], ["parcels", pack]])
    for (const part of [...skills, ...jobs]) expect(part.pack, part.id).toEqual(pack)
    expect(jobs.map((j) => j.canEdit)).toEqual([false, false])

    await t.ok("POST", "/api/packs/parcel-desk/detach", "carol")
    const after = await views(t)
    for (const part of [...after.agents, ...after.skills, ...after.integrations, ...after.jobs]) {
      expect(part.pack, part.id).toBeUndefined()
    }
    expect(after.jobs.map((j) => j.canEdit)).toEqual([true, true])
  })

  it("shows whoever admits a job what the form does not know of it", async () => {
    const strict = altered((c) => ({
      jobs: c.jobs.map((j) =>
        j.id === "late-parcels"
          ? { ...j, ownDatabaseLogin: true, schedule: { ...j.schedule!, startPaused: true } }
          : { ...j, push: { ...j.push!, maxBodyBytes: 2048 } }
      )
    }))
    const t = await setup({ packs: { list: () => [strict] } })
    await t.install("parcel-desk", { address })
    const { jobs: [late, lost] } = await views(t, "mia")
    expect(late).toMatchObject({ ownDatabaseLogin: true, schedule: { startPaused: true } })
    expect(lost).toMatchObject({ push: { maxBodyBytes: 2048, maxStringLength: 20 } })
    expect(lost).not.toHaveProperty("ownDatabaseLogin")
  })

  it("shows whoever admits a job what each member of the agent's team is told", async () => {
    const t = await setup()
    await t.install("parcel-desk", { address })
    const { jobs: [late] } = await views(t, "mia")
    const told = (id: string) => desk.agents.find((a) => a.id === id)!
    expect(late!.agent!.team).toEqual(["parcel-reader", "parcel-payer"].map((id) => ({
      id,
      tools: told(id).tools,
      instructions: told(id).instructions
    })))
  })

  it("does not say which keys are missing to someone who may not read the tenant's keys", async () => {
    const t = await setup()
    await t.install("parcel-desk", { address, model: { provider: "openai", id: "m" } })
    expect((await t.call("GET", "/api/config", "bob")).status).toBe(403)
    const [seen] = (await t.list("bob")).installed
    expect(seen).toMatchObject({ packId: "parcel-desk" })
    expect(seen).not.toHaveProperty("todo")
    expect((await t.list("carol")).installed[0]!.todo).toHaveLength(3)
  })

  it("says what is left to do for it as things are now, not as they were", async () => {
    const t = await setup()
    const keyed = await t.plan("parcel-desk", { address, model: { provider: "openai", id: "m" } })
    await t.ok("POST", "/api/packs/parcel-desk/install", "carol", {
      settings: { address, model: { provider: "openai", id: "m" } },
      plan: keyed.hash
    })
    const left = async () => (await t.list("mia")).installed[0]!.todo!.map((x) => [x.kind, x.slot, x.jobs])
    const jobs = ["acme-late-parcels", "acme-parcel-lost"]
    expect(await left()).toEqual([
      ["bind_key", "llm.openai.apiKey", jobs],
      ...jobs.map((id) => ["admit_job", undefined, [id]])
    ])
    await t.ok("PUT", "/api/config/bindings", "carol", {
      level: "tenant",
      scopeId: "",
      slot: "llm.openai.apiKey",
      secret: "kb-reader-acme",
      allowOverride: false
    })
    expect((await left()).map(([kind]) => kind)).toEqual(["admit_job", "admit_job"])
    // Written to the store, as no worker serves the agent here, without which no job is admitted.
    const { release } = (await views(t, "mia")).jobs[0]!
    await Effect.runPromise(t.store.putAdmission({
      tenant: acme,
      jobId: jobId("acme-late-parcels"),
      release,
      definitionHash: "-",
      grants: { view: ["operator"], edit: [], run: ["operator"] },
      waivedTools: [],
      approvedBy: "mia",
      approvedAt: "2026-12-23T10:00:00.000Z"
    }))
    expect(await left()).toEqual([["admit_job", undefined, ["acme-parcel-lost"]]])
  })
})

describe("the parts of an installed pack", () => {
  const reader = desk.agents.find((a) => a.id === "parcel-reader")!
  const skill = desk.skills[0]!
  /** Every way to change or delete a part by hand. */
  const byHand: ReadonlyArray<[what: string, method: string, path: string, body?: (t: Api) => Promise<unknown>]> = [
    ["agent", "PUT", "/api/definitions/agents/parcel-reader", async () => ({ ...reader, name: "Mine" })],
    ["skill", "PUT", "/api/definitions/skills/postage-rules", async () => ({ ...skill, text: "Refund all." })],
    ["job", "PUT", "/api/definitions/jobs/acme-late-parcels", async (t) => {
      const [late] = await Effect.runPromise(t.store.listJobDefinitions(acme))
      return { ...late!.job, name: "Mine" }
    }],
    ["integration", "PUT", "/api/integrations/parcels", async (t) => {
      const [saved] = await Effect.runPromise(t.store.listIntegrations(acme))
      const { baseUrl, id, subscription, tools } = saved!
      const operations = tools.map(({ amountParam, classification, keep, operationId }) => ({
        id: operationId,
        description: "Mine",
        classification,
        ...(amountParam ? { amountParam } : {}),
        ...(keep ? { keep } : {})
      }))
      return { id, baseUrl, subscription, operations }
    }],
    // In an order in which each can be deleted once it is nobody's part.
    ["job", "DELETE", "/api/definitions/jobs/acme-late-parcels"],
    ["job", "DELETE", "/api/definitions/jobs/acme-parcel-lost"],
    ["agent", "DELETE", "/api/definitions/agents/parcel-lead"],
    ["agent", "DELETE", "/api/definitions/agents/parcel-payer"],
    ["agent", "DELETE", "/api/definitions/agents/parcel-reader"],
    ["skill", "DELETE", "/api/definitions/skills/postage-rules"],
    ["integration", "DELETE", "/api/integrations/parcels"]
  ]

  it("cannot be changed or deleted by hand, and can once it is detached", async () => {
    const t = await setup()
    await t.install("parcel-desk", { address })
    const was = await t.rows()
    for (const [what, method, path, body] of byHand) {
      expect(await t.reason(await t.call(method, path, "carol", await body?.(t))), `${method} ${path}`)
        .toEqual([409, `this ${what} belongs to pack parcel-desk: detach the pack to change it by hand`])
    }
    // Saying again what is there is not a change.
    await t.ok("PUT", "/api/definitions/agents/parcel-reader", "carol", reader)
    expect(await t.rows()).toEqual(was)

    await t.ok("POST", "/api/packs/parcel-desk/detach", "carol")
    expect((await t.list()).installed).toEqual([])
    expect(await parts(t)).toEqual(whole)
    expect((await audited(t)).at(-1)).toBe("acme pack parcel-desk detached by carol")
    expect((await t.call("POST", "/api/packs/parcel-desk/detach", "carol")).status).toBe(404)
    for (const [, method, path, body] of byHand) await t.ok(method, path, "carol", await body?.(t))
    expect(await parts(t)).toEqual(nothing)
    // With its parts gone it can be installed again.
    expect((await t.install("parcel-desk", { address })).status).toBe(200)
  })

  it("keep what only a pack can say when the form saves a job again", async () => {
    const strict = altered((c) => ({
      jobs: c.jobs.map((j) =>
        j.id === "late-parcels"
          ? { ...j, ownDatabaseLogin: true, schedule: { ...j.schedule!, startPaused: true } }
          : { ...j, push: { ...j.push!, maxBodyBytes: 2048 } }
      )
    }))
    const t = await setup({ packs: { list: () => [strict] } })
    await t.install("parcel-desk", { address })
    await t.ok("POST", "/api/packs/parcel-desk/detach", "carol")
    const jobs = async () => (await Effect.runPromise(t.store.listJobDefinitions(acme))).map((d) => d.job)
    const [late, lost] = await jobs()
    expect([late!.ownDatabaseLogin, late!.schedule!.startPaused, lost!.push!.maxBodyBytes, lost!.push!.maxStringLength])
      .toEqual([true, true, 2048, 20])
    // What the console sends: it knows none of the four.
    const { ownDatabaseLogin: _o, tenant: _t, schedule, ...rest } = late!
    const { startPaused: _s, ...when } = schedule!
    await t.ok("PUT", `/api/definitions/jobs/${late!.id}`, "carol", { ...rest, name: "Mine", schedule: when })
    const { push, tenant: _u, ...other } = lost!
    const { maxBodyBytes: _b, maxStringLength: _m, ...sent } = push!
    const hook = { ...other, name: "Mine too", push: { format: "cloudevents", ...sent } }
    await t.ok("PUT", `/api/definitions/jobs/${lost!.id}`, "carol", hook)
    expect(await jobs()).toEqual([
      { ...late, name: "Mine" },
      { ...lost, name: "Mine too", push: { ...push, format: "cloudevents" } }
    ])
    // A start that is taken out takes what was said about it along.
    await t.ok("PUT", `/api/definitions/jobs/${late!.id}`, "carol", { ...rest, name: "Mine" })
    expect((await jobs())[0]).toEqual({ ...rest, tenant: "acme", name: "Mine", ownDatabaseLogin: true })
  })

  it("leaves what is not a part alone", async () => {
    const t = await setup()
    await t.install("parcel-desk", { address })
    const mine = { ...reader, id: "my-reader", name: "Mine" } // it uses the pack's API
    await t.ok("POST", "/api/definitions/agents", "carol", mine)
    await t.ok("PUT", "/api/definitions/agents/my-reader", "carol", { ...mine, name: "Still mine" })
    await t.ok("DELETE", "/api/definitions/agents/my-reader", "carol")
  })

  it("stay when the pack is no longer in git, and can still be detached", async () => {
    let inGit = packs.list()
    const catalog: PackCatalog = { list: () => inGit }
    const t = await setup({ packs: catalog })
    await t.install("parcel-desk", { address })
    inGit = []
    const seen = await t.list()
    expect(seen.packs).toEqual([])
    expect(seen.installed.map((i) => i.packId)).toEqual(["parcel-desk"])
    expect((await t.call("DELETE", "/api/integrations/parcels", "carol")).status).toBe(409)
    await t.ok("POST", "/api/packs/parcel-desk/detach", "carol")
    await t.ok("DELETE", "/api/integrations/parcels", "carol")
  })
})
