// What the revenue pack promises beyond what every pack is held to when it is read (its agents, tools, skills and jobs
// fit together: control-api's packs.test.ts): each write is one the platform can hold to an approval, agents that only
// read have none, and its jobs start as the README says. The pack installed and running is
// apps/worker/test/revenue.integration.test.ts.
import { decodeSpec } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"

const pack = new URL("../../../../packs/revenue/", import.meta.url)
const json = async (path: string) => JSON.parse(await readFile(new URL(path, pack), "utf8"))
const agent = async (id: string) => Effect.runPromise(decodeSpec(await json(`agents/${id}.spec.json`)))

describe("the revenue agents", () => {
  it("send money-bearing writes through an operation that names its amount, so the cap and approvals see it", async () => {
    const { operations } = await json("integrations/backoffice.json") as {
      operations: Array<{ id: string; amountParam?: string }>
    }
    expect(operations.find((o) => o.id === "sendReminder")?.amountParam).toBe("amount")
    expect((await agent("reminder-sender")).tools).toEqual(["backoffice.sendReminder"])
  })

  it("keep the writes out of every agent that only reads", async () => {
    const writes = ["backoffice.sendReminder", "backoffice.qualifyLead"]
    for (const id of ["payment-analyst", "reminder-writer", "revenue-digest", "collections-desk"]) {
      expect((await agent(id)).tools.filter((t) => writes.includes(t)), id).toEqual([])
    }
  })

  it("form a team whose lead has no tools, with the writer able to read nothing but its skill", async () => {
    expect(await agent("collections-desk")).toMatchObject({
      tools: [],
      team: ["payment-analyst", "reminder-writer", "reminder-sender"]
    })
    expect(await agent("reminder-writer")).toMatchObject({ tools: [], skills: ["dunning-rules"] })
  })
})

describe("the revenue jobs", () => {
  it("start by a webhook only on a declared event with a bounded, typed input, and by the clock on a weekday cron", async () => {
    const lead = await json("jobs/lead-qualification.job.json")
    expect(lead).toMatchObject({
      manual: false,
      push: { eventType: "com.acme.lead.created", input: { leadId: "string" } }
    })
    expect(lead.push.maxStringLength).toBeLessThanOrEqual(64)
    expect(lead.push.ratePerMinute).toBeLessThanOrEqual(60)
    expect((await json("jobs/revenue-digest.job.json")).schedule)
      .toMatchObject({ cron: "0 8 * * 1", timezone: "Europe/Rome", overlap: "skip" })
  })
})
