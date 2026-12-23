// Agent packs (docs/agent-packs-plan.md): how a pack is read from git, and what a preview says before anything is done.
import type { Peer } from "@agent-platform/arc-a2a/peers"
import { staticSecrets } from "@agent-platform/arc-config"
import { dbCatalogRoot, type Source } from "@agent-platform/arc-db"
import { type PackPlan, PackPlanSchema, type PacksView, PacksViewSchema } from "@agent-platform/contracts"
import { testCatalogRoot, testPacksRoot } from "@agent-platform/testing"
import { Effect, Schema } from "effect"
import { spawn } from "node:child_process"
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  createApp,
  decodeJob,
  demoUsers,
  DevAuthenticator,
  type Job,
  loadDataSources,
  loadPackCatalog,
  loadPluginCatalog,
  packsRoot,
  type Scopes
} from "../src"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

const temporal = await freshTemporal()

const packs = await Effect.runPromise(loadPackCatalog(testPacksRoot))
const plugins = await Effect.runPromise(loadPluginCatalog(testCatalogRoot, staticSecrets({})))
const shop = (await Effect.runPromise(loadDataSources(dbCatalogRoot))).list().find((s) => s.id === "shop")!
const stock: Peer = {
  id: "stock",
  card: "https://stock.example.com/a2a/stock/.well-known/agent-card.json",
  skill: "stock",
  secret: "a2a-stock",
  description: "Says what is in stock",
  classification: "internal",
  capability: "stock.ask",
  timeoutSeconds: 60
}

const temporary: string[] = []
afterAll(() => Promise.all(temporary.map((d) => rm(d, { recursive: true, force: true }))))

/** The folder of test packs, copied so a test can break it. */
const copied = async () => {
  const root = await mkdtemp(join(tmpdir(), "packs-"))
  temporary.push(root)
  await cp(testPacksRoot, root, { recursive: true })
  const at = (file: string) => join(root, "parcel-desk", file)
  return {
    root,
    at,
    /** Changes one JSON file of `parcel-desk`. */
    change: async (file: string, over: (old: any) => unknown) =>
      writeFile(at(file), JSON.stringify(over(JSON.parse(await readFile(at(file), "utf8")))))
  }
}
/** Why the folder does not load. */
const refusal = (root: string) => Effect.runPromise(Effect.flip(loadPackCatalog(root))).then((e) => String(e.cause))

describe("a pack in git", () => {
  it("is read whole: its parts, its settings and what it requires", () => {
    expect(packs.list().map((p) => p.id)).toEqual(["parcel-audit", "parcel-desk"])
    const desk = packs.list()[1]!
    expect(desk).toMatchObject({ title: "Parcel desk", version: "1.0.0", hash: expect.stringMatching(/^sha256:/) })
    expect(desk.agents.map((a) => a.id)).toEqual(["parcel-lead", "parcel-payer", "parcel-reader"])
    expect(desk.skills.map((s) => s.id)).toEqual(["postage-rules"])
    expect(desk.jobs.map((j) => j.id)).toEqual(["late-parcels", "parcel-lost"])
    expect(desk.integrations.map((i) => i.id)).toEqual(["parcels"])
  })

  it("is identified by what it says, not by how its files are laid out", async () => {
    const hashOf = async (root: string) =>
      (await Effect.runPromise(loadPackCatalog(root))).list().find((p) => p.id === "parcel-desk")!.hash
    const { root, at, change } = await copied()
    const before = await hashOf(root)
    await change("jobs/late-parcels.job.json", (j) => j) // on one line now
    expect(await hashOf(root)).toBe(before)
    // Everything counts: the text of a skill, the document of an API, a label.
    const skill = await readFile(at("skills/postage-rules/SKILL.md"), "utf8")
    await writeFile(at("skills/postage-rules/SKILL.md"), `${skill}Be polite.\n`)
    const second = await hashOf(root)
    await change("integrations/parcels.openapi.json", (d) => ({ ...d, info: { ...d.info, title: "Parcels 2" } }))
    const third = await hashOf(root)
    await change("pack.json", (p) => ({ ...p, title: "Parcels desk" }))
    expect(new Set([before, second, third, await hashOf(root)]).size).toBe(4)
  })

  it("loads from the repository's own folder", async () => {
    expect((await Effect.runPromise(loadPackCatalog(packsRoot))).list()).toEqual([])
  })

  const agent = "agents/parcel-reader.spec.json"
  const lead = "agents/parcel-lead.spec.json"
  const late = "jobs/late-parcels.job.json"
  const setting = (over: object) => (p: any) => ({ ...p, settings: [...p.settings, { label: "x", ...over }] })
  it.each<[string, string, (old: any) => unknown, string]>([
    ["a field it does not know", "pack.json", (p) => ({ ...p, secrets: [] }), "pack.json"],
    ["the id of another folder", "pack.json", (p) => ({ ...p, id: "other" }), "differs from the folder's name"],
    ["an agent not named as its file", agent, (a) => ({ ...a, id: "other" }), "differs from the file's name"],
    ["a misspelt field in an agent", agent, (a) => ({ ...a, tool: [] }), "agents/parcel-reader.spec.json"],
    [
      "a tool nobody offers",
      agent,
      (a) => ({ ...a, tools: ["parcels.listLatte"] }),
      "parcel-reader uses parcels.listLatte, which the pack neither brings nor requires"
    ],
    ["a skill it does not bring", agent, (a) => ({ ...a, skills: ["refunds"] }), "refunds is not a skill of the pack"],
    ["a member it does not bring", lead, (a) => ({ ...a, team: ["stranger"] }), "stranger is not an agent of the pack"],
    ["a peer it does not require", agent, (a) => ({ ...a, peers: ["stock"] }), "stock is not among the peers"],
    [
      "a member that talks with a person",
      agent,
      (a) => ({ ...a, conversation: true }),
      "parcel-reader talks with a person, so it cannot be in a team"
    ],
    [
      "a chat that starts on a schedule",
      lead,
      (a) => ({ ...a, conversation: true }),
      "an agent that talks with a person is started by hand only"
    ],
    ["more than the console's limits", agent, (a) => ({ ...a, limits: { ...a.limits, maxSteps: 90 } }), "25 steps"],
    ["a job of a tenant", late, (j) => ({ ...j, tenant: "acme" }), "a job of a pack names no tenant"],
    ["a job of a team", late, (j) => ({ ...j, team: "support" }), "a job of a pack names no tenant or team"],
    ["a job for an agent it does not bring", late, (j) => ({ ...j, agentId: "x" }), "x is not an agent of the pack"],
    ["a schedule that is too tight", late, (j) => ({ ...j, schedule: { every: "5s", overlap: "skip" } }), "every 1m"],
    ["a requirement nothing uses", "pack.json", (p) => ({ ...p, requires: { peers: ["stock"] } }), "stock"],
    [
      "a requirement it brings itself",
      "pack.json",
      (p) => ({ ...p, requires: { tools: ["parcels.getParcel"] } }),
      "parcels.getParcel is required and brought"
    ],
    ["an unknown setting", "pack.json", setting({ id: "a", kind: "instructions" }), "pack.json"],
    ["two settings of one id", "pack.json", setting({ id: "when", kind: "hook_secret", job: "late-parcels" }), "when"],
    [
      "two settings for one thing",
      "pack.json",
      setting({ id: "again", kind: "schedule", job: "late-parcels" }),
      "again changes the same thing as when"
    ],
    [
      "a setting of a part it does not have",
      "pack.json",
      setting({ id: "none", kind: "schedule", job: "parcel-lost" }),
      "none has nothing to change"
    ],
    [
      "one model setting for several models",
      agent,
      (a) => ({ ...a, model: { provider: "openai", id: "other" } }),
      "model has no single default"
    ],
    ["an operation the API does not have", "integrations/parcels.json", (i) => ({
      ...i,
      operations: [{ id: "gone", description: "d", classification: "internal" }]
    }), "integrations/parcels.json"]
  ])("does not load with %s", async (_, file, over, said) => {
    const { change, root } = await copied()
    await change(file, over)
    expect(await refusal(root)).toContain(said)
  })

  it("does not load with a file that is not a part, or with a part's file missing", async () => {
    for (
      const file of ["notes.txt", "agents/notes.txt", "integrations/other.openapi.json", "skills/postage-rules/run.sh"]
    ) {
      const { at, root } = await copied()
      await writeFile(at(file), "{}")
      expect(await refusal(root), file).toContain(`${file} is not part of a pack`)
    }
    for (const file of ["integrations/parcels.openapi.json", "pack.json"]) {
      const { at, root } = await copied()
      await rm(at(file))
      expect(await refusal(root)).toContain(`${file} is missing`)
    }
    const { at, root } = await copied()
    await symlink("/etc/hostname", at("agents/linked.spec.json"))
    expect(await refusal(root)).toContain("agents/linked.spec.json is not a plain file")
    expect(await refusal(join(root, "absent"))).toContain("PACKS_DIR")
  })

  it("says everything that is wrong with it at once", async () => {
    const { change, root } = await copied()
    await change(agent, (a) => ({ ...a, tools: ["x.y"], skills: ["refunds"] }))
    const said = await refusal(root)
    expect(said).toContain("parcel-desk: ")
    expect(said).toContain("parcel-reader uses x.y")
    expect(said).toContain("refunds is not a skill of the pack")
  })
})

const none = { teams: [], secrets: [] }
const everything = {
  ...none,
  secrets: ["kb-reader-acme"],
  apiKeys: { "api-parcels": ["api.parcels.example"], "a2a-stock": ["stock.example.com"] },
  hookSecrets: ["hook-parcels"],
  databases: ["shop"],
  peers: ["stock"],
  a2aClients: { auditors: "a2a-acme-auditors" }
}
const setup = async (
  given: { acme?: Scopes["tenants"][string]; shop?: Source; jobs?: Job[] } = {}
) => {
  const { store, pool } = await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller: temporal.controller,
    ingestToken: "ingest",
    jobs: given.jobs ?? [],
    scopes: {
      levels: ["organization", "tenant", "team", "job"],
      organization: {},
      tenants: { acme: given.acme ?? everything, globex: none }
    },
    plugins,
    dataSources: { list: () => [given.shop ?? shop] },
    peers: { list: () => [stock] },
    packs
  })
  const call = (method: string, path: string, user: string, body?: unknown) =>
    app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(user, Date.now())}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    })
  const reason = async (r: Response) => [r.status, ((await r.json()) as { error: string }).error]
  const ok = async (method: string, path: string, user: string, body?: unknown) => {
    const r = await call(method, path, user, body)
    expect(r.status, `${method} ${path}`).toBe(200)
    return r.json() as Promise<unknown>
  }
  const list = async (user = "carol"): Promise<PacksView> =>
    Schema.decodeUnknownSync(PacksViewSchema)(await ok("GET", "/api/packs", user))
  /** Decoded strictly: the answer has nothing the contract does not say. */
  const plan = async (pack: string, settings: Record<string, unknown> = {}, user = "carol"): Promise<PackPlan> =>
    Schema.decodeUnknownSync(PackPlanSchema)(await ok("POST", `/api/packs/${pack}/plan`, user, { settings }), {
      onExcessProperty: "error"
    })
  /** How many rows each table has. */
  const rows = async () => {
    const tables = await pool.query<{ name: string }>(
      "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY 1"
    )
    const counts: Record<string, number> = {}
    for (const { name } of tables.rows) {
      counts[name] = Number((await pool.query(`SELECT count(*) AS n FROM "${name}"`)).rows[0].n)
    }
    return counts
  }
  const addApi = (id: string, operation: string, over: object = {}) =>
    ok("POST", "/api/integrations", "carol", {
      id,
      baseUrl: "https://ledger.example",
      document: { openapi: "3.0.0", info: { title: id }, paths: { "/x": { get: { operationId: operation } } } },
      operations: [{ id: operation, description: "d", classification: "internal" }],
      ...over
    })
  return { app, store, call, reason, ok, list, plan, rows, addApi }
}
const address = "https://api.parcels.example/v2"
const kinds = (p: PackPlan) => p.blockers.map((b) => b.kind)

describe("the API's start", () => {
  it("stops at a bad pack and says which", async () => {
    const { change, root } = await copied()
    await change("agents/parcel-reader.spec.json", (a) => ({ ...a, tools: ["parcels.listLatte"] }))
    const { TEMPORAL_ADDRESS: _t, DATABASE_URL: _d, OIDC_ISSUER: _o, ...env } = process.env
    const server = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: { ...env, AUTH_MODE: "dev", PORT: "0", HOOK_PORT: "0", PACKS_DIR: root },
      stdio: ["ignore", "pipe", "pipe"]
    })
    let said = ""
    server.stdout.on("data", (d) => (said += d))
    server.stderr.on("data", (d) => (said += d))
    const code = await new Promise((resolve) => server.once("close", resolve))
    expect(code).not.toBe(0)
    expect(said).toContain("parcel-desk: parcel-reader uses parcels.listLatte")
  }, 60_000)
})

describe("packs in the API: who may", () => {
  it("lets operators and managers see them, and only a tenant admin preview one", async () => {
    const t = await setup()
    for (const user of ["bob", "mia"]) {
      const seen = await t.list(user)
      expect(seen.packs.map((p) => p.id)).toEqual(["parcel-audit", "parcel-desk"])
      expect(seen.canInstall).toBe(false)
      expect((await t.call("POST", "/api/packs/parcel-desk/plan", user, { settings: {} })).status).toBe(403)
    }
    expect((await t.call("GET", "/api/packs", "alice")).status).toBe(403)
    expect((await t.call("POST", "/api/packs/parcel-desk/plan", "alice", { settings: {} })).status).toBe(403)
    expect((await t.list()).canInstall).toBe(true)
  })

  it("shows a pack's parts, what a tenant may set and what the pack requires, never an instruction", async () => {
    const t = await setup()
    const [audit, desk] = (await t.list()).packs
    expect(desk!.parts.map((p) => `${p.kind} ${p.id}`)).toEqual([
      "integration parcels",
      "skill postage-rules",
      "agent parcel-payer",
      "agent parcel-reader",
      "agent parcel-lead",
      "job late-parcels",
      "job parcel-lost"
    ])
    expect(desk!.settings).toEqual([
      { id: "address", label: "Address of the parcels API", kind: "address", of: "parcels", required: true },
      {
        id: "key",
        label: "Key of the parcels API",
        kind: "key",
        of: "parcels",
        required: false,
        default: "api-parcels"
      },
      { id: "model", label: "Model", kind: "model", required: false, default: { provider: "ollama", id: "stand-in" } },
      {
        id: "when",
        label: "When to look for late parcels",
        kind: "schedule",
        of: "late-parcels",
        required: false,
        default: { cron: "0 7 * * 1", timezone: "Europe/Rome", overlap: "skip" }
      },
      {
        id: "hook",
        label: "Secret of the carrier's webhook",
        kind: "hook_secret",
        of: "parcel-lost",
        required: false,
        default: "hook-parcels"
      },
      {
        id: "days",
        label: "Late after this many days",
        kind: "input",
        of: "late-parcels",
        field: "days",
        required: false,
        default: 5
      }
    ])
    expect(audit!.requires).toEqual({
      servers: { "fake-kb": ["kb.search"] },
      databases: { shop: ["shop.open_tickets", "shop.refunds"] },
      peers: ["stock"],
      tools: ["ledger.listEntries"]
    })
    expect(JSON.stringify((await t.list()).packs)).not.toContain("from your tools only")
  })

  it("refuses a pack, a setting or a body it does not know", async () => {
    const t = await setup()
    const plan = (id: string, body: unknown) => t.call("POST", `/api/packs/${id}/plan`, "carol", body)
    expect((await plan("absent", { settings: {} })).status).toBe(404)
    expect(await t.reason(await plan("parcel-desk", { settings: { constructor: "x" } })))
      .toEqual([400, "parcel-desk has no setting constructor"])
    expect((await plan("parcel-desk", {})).status).toBe(400)
    expect((await plan("parcel-desk", { settings: { address: "x".repeat(70_000) } })).status).toBe(413)
  })
})

describe("the preview of a pack", () => {
  it("passes a lead and members that exist only in the pack, and names what it would add", async () => {
    const t = await setup()
    const p = await t.plan("parcel-desk", { address })
    expect(p.blockers).toEqual([])
    // A job is named after the tenant, as job ids are unique across tenants.
    expect(p.parts.map((x) => `${x.kind} ${x.id}`)).toEqual([
      "integration parcels",
      "skill postage-rules",
      "agent parcel-payer",
      "agent parcel-reader",
      "agent parcel-lead",
      "job acme-late-parcels",
      "job acme-parcel-lost"
    ])
    expect(p.parts.every((x) => x.version.startsWith("sha256:"))).toBe(true)
    expect(p.todo.filter((x) => x.kind === "admit_job").flatMap((x) => x.jobs))
      .toEqual(["acme-late-parcels", "acme-parcel-lost"])
  })

  it("says the versions the same parts would have when made by hand", async () => {
    const t = await setup()
    const p = await t.plan("parcel-desk", { address })
    const desk = packs.list().find((x) => x.id === "parcel-desk")!
    await t.ok("POST", "/api/integrations", "carol", { ...desk.integrations[0], baseUrl: address })
    await t.ok("POST", "/api/definitions/skills", "carol", desk.skills[0])
    for (const id of ["parcel-payer", "parcel-reader", "parcel-lead"]) {
      await t.ok("POST", "/api/definitions/agents", "carol", desk.agents.find((a) => a.id === id))
    }
    const made = await t.ok("GET", "/api/definitions", "carol") as {
      agents: Array<{ id: string; version: string }>
      skills: Array<{ id: string; version: string }>
    }
    const apis = await t.ok("GET", "/api/integrations", "carol") as {
      integrations: Array<{ id: string; version: string }>
    }
    const saved = new Map([...made.agents, ...made.skills, ...apis.integrations].map((x) => [x.id, x.version]))
    for (const part of p.parts.filter((x) => x.kind !== "job")) expect(part.version, part.id).toBe(saved.get(part.id))
  })

  it("writes nothing and starts nothing", async () => {
    const t = await setup()
    const before = [await t.rows(), await temporal.probe.schedules(), await temporal.probe.started()]
    await t.plan("parcel-desk", { address })
    await t.plan("parcel-audit")
    await t.list()
    expect([await t.rows(), await temporal.probe.schedules(), await temporal.probe.started()]).toEqual(before)
  })

  it("has a hash that changes with what would be installed and for whom", async () => {
    const t = await setup({ acme: everything })
    const first = await t.plan("parcel-desk", { address })
    expect(await t.plan("parcel-desk", { address })).toEqual(first)
    const others = [
      await t.plan("parcel-desk", { address, days: 6 }),
      await t.plan("parcel-desk", { address: "https://api.parcels.example/v3" }),
      await t.plan("parcel-desk", { address }, "zed"),
      await t.plan("parcel-audit")
    ]
    await t.addApi("parcels", "listLate")
    others.push(await t.plan("parcel-desk", { address }))
    expect(new Set([first, ...others].map((p) => p.hash)).size).toBe(6)
  })

  it("puts each setting in the part it belongs to", async () => {
    const t = await setup()
    const versions = async (settings: object) =>
      new Map((await t.plan("parcel-desk", { address, ...settings })).parts.map((p) => [p.id, p.version]))
    const base = await versions({})
    const changed = async (settings: object) => {
      const now = await versions(settings)
      return [...now].filter(([id, v]) => base.get(id) !== v).map(([id]) => id)
    }
    expect(await changed({ key: "a2a-stock" })).toEqual(["parcels"])
    expect(await changed({ model: { provider: "anthropic", id: "m" } })).toEqual([
      "parcel-payer",
      "parcel-reader",
      "parcel-lead"
    ])
    expect(await changed({ when: { every: "1d", overlap: "skip" } })).toEqual(["acme-late-parcels"])
    expect(await changed({ days: 9 })).toEqual(["acme-late-parcels"])
    expect(await changed({ hook: "other" })).toEqual(["acme-parcel-lost"])
    // Saying the default is saying nothing.
    expect(await changed({ days: 5, key: "api-parcels" })).toEqual([])
  })

  it("reports everything in the way at once, and who can lift it", async () => {
    const t = await setup({ acme: none })
    await t.addApi("parcels", "listLate")
    await t.ok("POST", "/api/definitions/skills", "carol", { id: "postage-rules", description: "d", text: "t" })
    const p = await t.plan("parcel-desk", { address, days: "five" })
    expect(p.blockers).toEqual([
      {
        kind: "setting",
        setting: "days",
        reason: "give a number",
        parts: [{ kind: "job", id: "acme-late-parcels" }],
        solvedBy: "tenant_admin"
      },
      {
        kind: "id_taken",
        reason: "an integration with this id already exists",
        parts: [{ kind: "integration", id: "parcels" }],
        solvedBy: "tenant_admin"
      },
      {
        kind: "id_taken",
        reason: "a skill with this id already exists",
        parts: [{ kind: "skill", id: "postage-rules" }],
        solvedBy: "tenant_admin"
      },
      {
        kind: "key",
        reason: "the secret api-parcels may not be sent to api.parcels.example",
        parts: [{ kind: "integration", id: "parcels" }],
        solvedBy: "platform",
        scopes: "\"apiKeys\": {\"api-parcels\":[\"api.parcels.example\"]}"
      },
      {
        kind: "hook_secret",
        reason: "hook-parcels is not a secret this tenant's webhooks may use",
        parts: [{ kind: "job", id: "acme-parcel-lost" }],
        solvedBy: "platform",
        scopes: "\"hookSecrets\": [\"hook-parcels\"]"
      }
    ])
  })

  it("never proposes to send a key to the address a pack gives as an example", async () => {
    const t = await setup({ acme: none })
    for (const settings of [{}, { address: "nowhere" }]) {
      const p = await t.plan("parcel-desk", settings)
      expect(p.blockers.find((b) => b.kind === "setting")).toMatchObject({ setting: "address" })
      expect(kinds(p)).not.toContain("key")
      expect(JSON.stringify(p.blockers)).not.toContain("api.parcels.example")
    }
  })

  it("reports each thing a pack requires and the tenant lacks, until there is none", async () => {
    const bare = await setup({ acme: none })
    const p = await bare.plan("parcel-audit")
    expect(p.blockers).toEqual([
      {
        kind: "server",
        reason: "the catalog server fake-kb is not granted with kb.search",
        parts: [{ kind: "agent", id: "audit-mail" }],
        solvedBy: "tenant_admin"
      },
      {
        kind: "database",
        reason: "this tenant does not have the data source shop",
        parts: [{ kind: "agent", id: "audit-books" }, { kind: "agent", id: "audit-caller" }],
        solvedBy: "platform",
        scopes: "\"databases\": [\"shop\"]"
      },
      {
        kind: "peer",
        reason: "stock is not one of this tenant's peers",
        parts: [{ kind: "agent", id: "audit-caller" }],
        solvedBy: "platform",
        scopes: "\"peers\": [\"stock\"]"
      },
      {
        kind: "tool",
        reason: "no API of this tenant offers ledger.listEntries",
        parts: [{ kind: "agent", id: "audit-books" }],
        solvedBy: "tenant_admin"
      },
      {
        kind: "a2a_client",
        reason: "auditors is not one of this tenant's A2A clients",
        parts: [{ kind: "job", id: "acme-audit" }],
        solvedBy: "platform",
        scopes: "\"a2aClients\": {\"auditors\":\"<the secret that holds its token>\"}"
      }
    ])

    const t = await setup()
    expect(kinds(await t.plan("parcel-audit"))).toEqual(["server", "tool"])
    await t.addApi("ledger", "listEntries")
    const entry = plugins.list().find((x) => x.id === "fake-kb")!
    await t.ok("PUT", "/api/config/bindings", "carol", {
      level: "tenant",
      scopeId: "",
      slot: "mcp.fake-kb.password",
      secret: "kb-reader-acme",
      allowOverride: true
    })
    await t.ok("POST", "/api/plugins/fake-kb/grant", "carol", {
      entryHash: entry.hash,
      tools: ["kb.search"],
      reason: "the audit searches it"
    })
    const clear = await t.plan("parcel-audit")
    expect(clear.blockers).toEqual([])
    // The data source is there and no login is bound for it: that is work for after, not a reason to refuse.
    expect(clear.todo).toEqual([
      { kind: "bind_key", slot: "db.shop.url", reason: "no secret is bound to db.shop.url", jobs: ["acme-audit"] },
      { kind: "admit_job", reason: "a manager admits acme-audit before it runs", jobs: ["acme-audit"] }
    ])
  })

  it("says when a listed peer's token may not go to its host", async () => {
    const t = await setup({ acme: { ...everything, apiKeys: {} } })
    expect((await t.plan("parcel-audit")).blockers.find((b) => b.kind === "peer")).toMatchObject({
      reason: "the token of the peer stock may not be sent to stock.example.com",
      scopes: "\"apiKeys\": {\"a2a-stock\":[\"stock.example.com\"]}"
    })
  })

  it("holds the pack's teams to the rules of the console, with what the tenant's sources say of their tools", async () => {
    const guarded: Source = {
      ...shop,
      queries: shop.queries.map((q) => q.name === "shop.refunds" ? { ...q, classification: "restricted" as const } : q)
    }
    const t = await setup({ shop: guarded })
    const p = await t.plan("parcel-audit")
    expect(p.blockers.find((b) => b.kind === "rule")).toEqual({
      kind: "rule",
      reason: "audit-books holds a restricted tool and audit-mail is low_trust: they cannot work in one team",
      parts: [{ kind: "agent", id: "audit-lead" }],
      solvedBy: "platform"
    })
    // The rest is still said.
    expect(kinds(p)).toEqual(["server", "tool", "rule"])
  })

  it("refuses a setting that cannot be used, and goes on with the rest", async () => {
    const t = await setup()
    const p = await t.plan("parcel-desk", {
      address: "ftp://parcels.example",
      key: "not a name",
      model: { provider: "acme-cloud", id: "m" },
      when: { every: "5s", overlap: "skip" },
      hook: 7,
      days: "five"
    })
    expect(p.blockers.map((b) => [b.setting, b.kind, b.reason])).toEqual([
      ["address", "setting", "the base URL must be a plain http or https address"],
      ["key", "setting", "give the name of a secret"],
      ["model", "setting", "choose the model provider: ollama, anthropic or openai"],
      ["when", "setting", "repeat between every 1m and every 365d"],
      ["hook", "setting", "give the name of a secret"],
      ["days", "setting", "give a number"]
    ])
  })

  it("knows an id that git, another tenant or a worker has taken", async () => {
    const inGit = await Effect.runPromise(
      decodeJob({ id: "acme-parcel-lost", tenant: "acme", name: "n", agentId: "a", input: {}, manual: true })
    )
    const t = await setup({ jobs: [inGit] })
    await t.app.request("/internal/agents", {
      method: "POST",
      headers: { "x-ingest-token": "ingest", "content-type": "application/json" },
      body: JSON.stringify({
        tenant: "acme",
        id: "parcel-lead",
        name: "From git",
        description: "d",
        riskTier: "standard",
        tools: [],
        limits: { maxSteps: 4, approvalTimeoutMs: 60_000 }
      })
    })
    // globex names a job as acme's would be: both would have one id.
    const theirs = (id: string) => ({ ...inGit, id, tenant: "globex" }) as Job
    await Effect.runPromise(t.store.insertJobDefinition({
      tenant: theirs("x").tenant,
      id: theirs("acme-late-parcels").id,
      job: theirs("acme-late-parcels"),
      createdBy: "zed",
      createdAt: new Date().toISOString()
    }))
    const p = await t.plan("parcel-desk", { address })
    expect(p.blockers.map((b) => [b.reason, b.parts.map((x) => x.id), b.solvedBy])).toEqual([
      ["an agent in git has this id", ["parcel-lead"], "platform"],
      ["this job id is already taken", ["acme-late-parcels"], "platform"],
      ["a job in git has this id", ["acme-parcel-lost"], "platform"]
    ])
  })

  it("does not look at what another tenant has", async () => {
    const t = await setup()
    await t.addApi("parcels", "listLate")
    expect(kinds(await t.plan("parcel-desk", { address }))).toContain("id_taken")
    expect(kinds(await t.plan("parcel-desk", { address }, "zed"))).toEqual(["key", "hook_secret"])
  })
})
