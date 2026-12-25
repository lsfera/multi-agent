// The pattern agents as the generic worker serves them: each spec file decodes, a team's members exist, every tool a
// spec names is an operation of the demo's integration, and what a pattern depends on is in its spec. The agents
// running is in apps/worker/test/patterns.integration.test.ts.
import { decodeSpec } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

const repo = new URL("../../../../", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, repo), "utf8")) as Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const ids = [
  "reply-desk",
  "reply-drafter",
  "reply-critic",
  "front-desk",
  "billing-helper",
  "sales-helper",
  "pack-desk",
  "pack-planner",
  "overdue-analyst",
  "weekly-digest",
  "panel-desk",
  "credit-assessor"
]
const specs = new Map(
  await Promise.all(
    ids.map(async (id) =>
      [id, await Effect.runPromise(decodeSpec(await json(`tenants/acme/agents/${id}.spec.json`)))] as const
    )
  )
)
const spec = (id: string) => specs.get(id)!
const demo = await json("agents/examples/patterns/demo.json")
const offered = new Set(demo["integration"].operations.map((o: { id: string }) => `${demo["integration"].id}.${o.id}`))
const jobs = ["reply-review", "front-desk", "management-pack", "credit-panel"]
const leads = ["reply-desk", "front-desk", "pack-desk", "panel-desk"]

describe("the pattern agents", () => {
  it("decode, and name only tools the demo's integration offers", () => {
    for (const [id, s] of specs) for (const tool of s.tools) expect(offered, `${id}: ${tool}`).toContain(tool)
  })

  it("have a job each, run by a lead whose team exists, with every lead holding no tool of its own", async () => {
    for (const [i, lead] of leads.entries()) {
      const job = await json(`tenants/acme/jobs/${jobs[i]}.job.json`)
      expect(job).toMatchObject({ agentId: lead, manual: true })
      expect(spec(lead).tools).toEqual([])
      for (const member of spec(lead).team!) expect(ids, `${lead}: ${member}`).toContain(member)
    }
    expect(demo["alsoAdmit"]).toEqual(jobs)
  })

  it("reflection: the critic only judges, and drafter and critic read the same rules", () => {
    expect(spec("reply-critic").tools).toEqual([])
    expect(spec("reply-critic").skills).toEqual(spec("reply-drafter").skills)
    expect(spec("reply-desk").team).toEqual(["reply-drafter", "reply-critic"])
    expect(spec("reply-critic").output["approved"]!.type).toBe("boolean")
  })

  it("routing: each specialist reads one thing and writes nothing, and the router has only them", () => {
    expect(spec("front-desk").team).toEqual(["billing-helper", "sales-helper"])
    for (const id of ["billing-helper", "sales-helper"]) {
      expect(spec(id).tools).toHaveLength(1)
      expect(spec(id).tools[0]).toMatch(/^office\.(list|get)/)
    }
    expect(spec("front-desk").output["routedTo"]!.enum).toEqual(["billing-helper", "sales-helper", "none"])
  })

  it("plan then execute: the planner has no tools and the plan may only name the two members that can act", () => {
    expect(spec("pack-planner").tools).toEqual([])
    expect(spec("pack-desk").team).toEqual(["pack-planner", "overdue-analyst", "weekly-digest"])
    expect(spec("pack-planner").instructions).toContain("overdue-analyst")
    expect(spec("pack-planner").instructions).toContain("weekly-digest")
  })

  it("voting: one assessor, whose vote is one of three words, asked as many times as there are votes", () => {
    expect(spec("panel-desk").team).toEqual(["credit-assessor"])
    expect(spec("credit-assessor").output["vote"]!.enum).toEqual(["approve", "reject", "abstain"])
    expect(spec("panel-desk").output["decision"]!.enum).toEqual(["approve", "reject", "needs a human"])
  })
})
