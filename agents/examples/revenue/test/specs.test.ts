// The revenue examples as the generic worker serves them: each spec file decodes, a team's members exist, every tool a
// spec names is an operation of the demo's integration, each write is one the platform can hold to an approval, and
// every skill is one its tenant has. The agents running is covered by the worker's own team and trigger tests.
import { decodeSpec } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

const repo = new URL("../../../../", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, repo), "utf8")) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const ids = [
  "collections-desk",
  "payment-analyst",
  "reminder-writer",
  "reminder-sender",
  "lead-qualifier",
  "revenue-digest"
]

const specs = await Promise.all(
  ids.map(async (id) => Effect.runPromise(decodeSpec(await json(`agents/specs/${id}.spec.json`))))
)
const demo = await json("agents/examples/revenue/demo.json")
const openapi = await json("agents/examples/revenue/openapi.json")
const operations: Array<{ id: string; amountParam?: string }> = demo["integration"].operations
const documented = new Set(
  Object.values(openapi["paths"] as Record<string, Record<string, { operationId: string }>>)
    .flatMap((p) => Object.values(p).map((o) => o.operationId))
)

describe("the revenue agents", () => {
  it("decode, and each file is named for its id", () => {
    expect(specs.map((s) => s.id)).toEqual(ids)
  })

  it("name only tools that the demo's integration offers, and the integration only what the API documents", () => {
    const offered = new Set(operations.map((o) => `${demo["integration"].id}.${o.id}`))
    for (const spec of specs) for (const tool of spec.tools) expect(offered, `${spec.id}: ${tool}`).toContain(tool)
    for (const op of operations) expect(documented, op.id).toContain(op.id)
  })

  it("send money-bearing writes through an operation that names its amount, so the cap and approvals see it", () => {
    expect(operations.find((o) => o.id === "sendReminder")?.amountParam).toBe("amount")
    expect(specs.find((s) => s.id === "reminder-sender")?.tools).toEqual(["backoffice.sendReminder"])
  })

  it("keep the writes out of every agent that only reads", () => {
    const writes = ["backoffice.sendReminder", "backoffice.qualifyLead"]
    for (const id of ["payment-analyst", "reminder-writer", "revenue-digest", "collections-desk"]) {
      expect(specs.find((s) => s.id === id)!.tools.filter((t) => writes.includes(t)), id).toEqual([])
    }
  })

  it("form a team whose members all exist, with the writer able to read nothing but its skill", () => {
    const lead = specs.find((s) => s.id === "collections-desk")!
    expect(lead.team).toEqual(["payment-analyst", "reminder-writer", "reminder-sender"])
    expect(lead.tools).toEqual([])
    for (const member of lead.team!) expect(ids).toContain(member)
    expect(specs.find((s) => s.id === "reminder-writer")).toMatchObject({ tools: [], skills: ["dunning-rules"] })
  })

  it("use skills that exist and that their tenant has", async () => {
    const { tenants } = await json("config/scopes.json")
    for (const spec of specs) {
      for (const skill of spec.skills ?? []) {
        expect((await readdir(new URL("skills", repo))).includes(skill), skill).toBe(true)
        expect(tenants["acme"].skills, `${spec.id}: ${skill}`).toContain(skill)
      }
    }
  })
})

describe("the revenue jobs", () => {
  const jobs = async () =>
    Promise.all(["collections", "lead-qualification", "revenue-digest"].map((id) => json(`jobs/${id}.job.json`)))

  it("run the agents above, and the demo admits each of them", async () => {
    for (const job of await jobs()) {
      expect(ids, job["id"]).toContain(job["agentId"])
      expect(demo["alsoAdmit"], job["id"]).toContain(job["id"])
    }
  })

  it("start by a webhook only on a declared event with a bounded, typed input, and by the clock on a weekday cron", async () => {
    const [, lead, digest] = await jobs()
    expect(lead).toMatchObject({
      manual: false,
      push: { eventType: "com.acme.lead.created", input: { leadId: "string" } }
    })
    expect(lead!["push"].maxStringLength).toBeLessThanOrEqual(64)
    expect(lead!["push"].ratePerMinute).toBeLessThanOrEqual(60)
    expect(digest!["schedule"]).toMatchObject({ cron: "0 8 * * 1", timezone: "Europe/Rome", overlap: "skip" })
  })
})
