import { Effect } from "effect"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator, loadSkillCatalog } from "../src"
import type { DefinitionsView, JobView } from "../src/domain/types"
import { usableSkills } from "../src/service/sources"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()

// Skills written in the console: who may write one, what an agent may name, and what a change does to an admission.

const inGit = { id: "refunds", description: "Money returned", text: "Refund within 30 days." }
/** In the folder of acme alone (tenants/acme/skills), so listed nowhere. */
const house = { id: "house-style", description: "How we write", text: "Short sentences." }
const mine = { id: "greetings", description: "How to greet", text: "Say hello." }
const agent = {
  id: "helper",
  name: "Helper",
  description: "Helps",
  riskTier: "standard",
  instructions: "Help.",
  tools: [],
  skills: ["greetings"],
  output: { answer: { type: "string", description: "The answer" } },
  limits: { maxSteps: 4, approvalTimeoutMs: 60_000 },
  model: { provider: "ollama", id: "stand-in" }
}
const scopes = {
  levels: ["organization", "tenant"],
  organization: {},
  tenants: { acme: { teams: [], secrets: [], skills: ["refunds"] } }
} as const

const setup = async (own: ReadonlyArray<typeof house> = []) => {
  const { store } = await freshStore({ sample: true })
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: temporal.controller,
    ingestToken: "ingest",
    scopes: scopes as never,
    skills: { list: () => [inGit], ownOf: (tenant) => tenant === "acme" ? own : [] }
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const reason = async (r: Response) => ((await r.json()) as { error: string }).error
  const view = async () => (await (await call("GET", "/api/definitions", "carol")).json()) as DefinitionsView
  const worker = async () =>
    (await (await app.request("/internal/skills?tenant=acme", { headers: { "x-ingest-token": "ingest" } }))
      .json()) as Array<{ id: string; version: string; skill?: unknown }>
  const create = (skill: object = mine, user = "carol") => call("POST", "/api/definitions/skills", user, skill)
  /** What a worker that serves the agent as saved reports. */
  const register = async () => {
    const spec = (await view()).agents[0]!
    const skill = (await worker()).find((s) => s.id === "greetings")!
    const res = await app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({
        id: "helper",
        tenant: "acme",
        name: "Helper",
        description: "Helps",
        riskTier: "standard",
        tools: [],
        skills: ["greetings"],
        specHash: spec.version,
        source: "console",
        integrations: { "skill:greetings": skill.version },
        limits: agent.limits
      })
    })
    expect([res.status, res.status === 200 ? "" : await res.text()]).toEqual([200, ""])
  }
  const job = async () => ((await (await call("GET", "/api/jobs", "mia")).json()) as JobView[])[0]!
  return { store, call, reason, view, worker, create, register, job }
}

describe("skills written in the console", () => {
  it("are written by a tenant admin only", async () => {
    const t = await setup()
    expect((await t.create(mine, "mia")).status).toBe(403)
    expect((await t.create(mine, "bob")).status).toBe(403)
    expect((await t.create()).status).toBe(200)
    expect((await t.create()).status).toBe(409)
    expect((await t.call("PUT", "/api/definitions/skills/greetings", "mia", mine)).status).toBe(403)
    expect((await t.call("DELETE", "/api/definitions/skills/greetings", "mia")).status).toBe(403)
  })

  it("are listed beside the tenant's skills from git, which they cannot replace", async () => {
    const t = await setup()
    await t.create()
    expect((await t.view()).skills.map((s) => [s.id, s.origin])).toEqual([["greetings", "console"], ["refunds", "git"]])
    expect((await t.create({ ...mine, id: "refunds" })).status).toBe(409)
    expect((await t.call("DELETE", "/api/definitions/skills/refunds", "carol")).status).toBe(409)
    expect((await t.call("PUT", "/api/definitions/skills/refunds", "carol", { ...mine, id: "refunds" })).status).toBe(
      409
    )
  })

  it("are refused with a bad id, no text or more than 16 KB", async () => {
    const t = await setup()
    for (
      const bad of [
        { id: "Bad Id" },
        { text: "  " },
        { description: "" },
        { description: "a\nb" },
        { text: "é".repeat(8_193) }
      ]
    ) expect((await t.create({ ...mine, ...bad })).status).toBe(400)
  })

  it("reach a worker with their content, which one in git does not", async () => {
    const t = await setup()
    await t.create()
    const served = await t.worker()
    expect(served.find((s) => s.id === "greetings")!.skill).toEqual(mine)
    expect(served.find((s) => s.id === "refunds")!.skill).toBeUndefined()
  })

  it("cannot be deleted while an agent reads them", async () => {
    const t = await setup()
    await t.create()
    expect((await t.call("POST", "/api/definitions/agents", "carol", agent)).status).toBe(200)
    const refused = await t.call("DELETE", "/api/definitions/skills/greetings", "carol")
    expect(refused.status).toBe(409)
    expect(await t.reason(refused)).toContain("helper")
    await t.call("DELETE", "/api/definitions/agents/helper", "carol")
    expect((await t.call("DELETE", "/api/definitions/skills/greetings", "carol")).status).toBe(200)
  })

  it("make an admission stale when changed, and show the manager both texts", async () => {
    const t = await setup()
    await t.create()
    await t.call("POST", "/api/definitions/agents", "carol", agent)
    await t.register()
    await t.call("POST", "/api/definitions/jobs", "carol", {
      id: "greet",
      name: "Greet",
      agentId: "helper",
      input: {},
      manual: true
    })
    expect((await t.job()).skills).toMatchObject([{ id: "greetings", state: "read", text: "Say hello." }])
    const admit = await t.call("POST", "/api/jobs/greet/admit", "mia", {
      release: (await t.job()).release,
      view: ["operator"],
      edit: [],
      run: ["operator"]
    })
    expect(admit.status).toBe(200)

    await t.call("PUT", "/api/definitions/skills/greetings", "carol", { ...mine, text: "Say good day." })
    const changed = await t.job()
    expect(changed.admission.status).toBe("stale")
    expect(changed.skills).toMatchObject([{
      id: "greetings",
      state: "changed",
      text: "Say good day.",
      previous: { text: "Say hello." }
    }])
    expect((await t.call("POST", "/api/jobs/greet/run", "bob")).status).toBe(403)
  })
})

describe("a skill in a tenant's own folder", () => {
  it("is the tenant's without being listed: an agent may read it, and the console cannot take its id", async () => {
    const t = await setup([house])
    expect((await t.view()).skills.map((s) => [s.id, s.origin])).toEqual([["house-style", "git"], ["refunds", "git"]])
    expect((await t.worker()).map((s) => s.id).sort()).toEqual(["house-style", "refunds"])
    const reads = { ...agent, skills: ["house-style"] }
    expect((await t.call("POST", "/api/definitions/agents", "carol", reads)).status).toBe(200)
    expect((await t.create({ ...mine, id: "house-style" })).status).toBe(409)
    expect((await t.call("DELETE", "/api/definitions/skills/house-style", "carol")).status).toBe(409)
  })

  it("is not another tenant's, even if that one is listed for its id", () => {
    const catalog = { list: () => [inGit], ownOf: (tenant: string) => tenant === "acme" ? [house] : [] }
    const listed = {
      ...scopes,
      tenants: { ...scopes.tenants, globex: { teams: [], secrets: [], skills: ["house-style"] } }
    }
    expect(usableSkills("globex" as never, listed as never, catalog, [])).toEqual([])
  })

  it("is read from the folders of the tenants there are, and cannot have a common one's id", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skills-"))
    const write = async (folder: string, id: string) => {
      await mkdir(join(dir, folder, id), { recursive: true })
      await writeFile(join(dir, folder, id, "SKILL.md"), `---\nname: ${id}\ndescription: About ${id}\n---\nDo it.\n`)
    }
    await write("skills", "refunds")
    await write("tenants/acme/skills", "house-style")
    const load = (tenants: string[], folder = "tenants") =>
      loadSkillCatalog(join(dir, "skills"), { folder: join(dir, folder), tenants })
    const catalog = await Effect.runPromise(load(["acme", "globex"])) // globex has no folder: right
    expect(catalog.list().map((s) => s.id)).toEqual(["refunds"])
    expect(catalog.ownOf("acme").map((s) => s.id)).toEqual(["house-style"])
    expect(catalog.ownOf("globex")).toEqual([])
    const refusal = async (what: ReturnType<typeof load>) => String((await Effect.runPromise(Effect.flip(what))).cause)
    expect(await refusal(load(["acme"], "tenant"))).toContain("TENANTS_DIR")
    await write("tenants/globex/skills", "refunds")
    expect(await refusal(load(["acme", "globex"]))).toBe("globex/refunds: a common skill has this id")
  })
})

describe("a trial of an agent whose skill was just changed", () => {
  it("waits until the worker serves the new text", async () => {
    const t = await setup()
    await t.create()
    await t.call("POST", "/api/definitions/agents", "carol", agent)
    await t.register()
    await t.call("PUT", "/api/definitions/skills/greetings", "carol", { ...mine, text: "Say good day." })
    const early = await t.call("POST", "/api/agents/helper/try", "carol", { input: { question: "hi" } })
    expect(early.status).toBe(409)
    expect(await t.reason(early)).toContain("skills")
    expect((await t.call("POST", "/api/agents/helper/tests/run", "carol", {})).status).toBe(409)
    await t.register()
    const tried = await t.call("POST", "/api/agents/helper/try", "carol", { input: { question: "hi" } })
    expect(tried.status).toBe(200)
    // On record as a trial from its start, before a worker has reported it.
    const { runId } = (await tried.json()) as { runId: string }
    const kept = (await (await t.call("GET", `/api/runs/${runId}`, "carol")).json()) as { run: unknown }
    expect(kept.run).toMatchObject({ id: runId, requester: "carol", status: "running", trial: true })
  })
})

describe("a skill taken out of an agent", () => {
  it("can be deleted before any worker serves the new spec", async () => {
    const t = await setup()
    await t.create()
    await t.call("POST", "/api/definitions/agents", "carol", agent)
    await t.register()
    const { skills: _, ...without } = agent
    expect((await t.call("PUT", "/api/definitions/agents/helper", "carol", without)).status).toBe(200)
    expect((await t.view()).skills.find((s) => s.id === "greetings")!.usedBy).toEqual([])
    expect((await t.call("DELETE", "/api/definitions/skills/greetings", "carol")).status).toBe(200)
  })
})

describe("a skill in git added under an id the console had", () => {
  it("leaves a tenant that does not have it its own", async () => {
    const t = await setup()
    await t.store.insertSkillDefinition({
      tenant: "globex" as never,
      id: "refunds",
      skill: { ...inGit, text: "Our own rule." },
      createdBy: "gina",
      createdAt: "2026-12-17T00:00:00.000Z"
    }).pipe(Effect.runPromise)
    const theirs = usableSkills(
      "globex" as never,
      scopes as never,
      { list: () => [inGit], ownOf: () => [] },
      await Effect.runPromise(t.store.listSkillDefinitions("globex" as never))
    )
    expect(theirs.map((s) => [s.origin, s.skill.text])).toEqual([["console", "Our own rule."]])
  })

  it("is the one in force for a tenant that has it", async () => {
    const t = await setup()
    await t.store.insertSkillDefinition({
      tenant: "acme" as never,
      id: "refunds",
      skill: { ...inGit, text: "Refund anything." },
      createdBy: "carol",
      createdAt: "2026-12-17T00:00:00.000Z"
    }).pipe(Effect.runPromise)
    expect((await t.view()).skills).toMatchObject([{ id: "refunds", origin: "git", text: inGit.text }])
    expect((await t.worker()).map((s) => s.skill)).toEqual([undefined])
  })
})
