import type { HostInstall, Run } from "@agent-platform/contracts"
import { CardFailureSchema, PeerClassificationSchema, RunIdSchema, TenantIdSchema } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import {
  aboutRun,
  amountText,
  cardFailureText,
  classificationText,
  count,
  cronText,
  durationText,
  fieldText,
  firstLine,
  installText,
  machineText,
  partlyInstalled,
  reachText,
  runName,
  scheduleText,
  shareText,
  slotText,
  statusText,
  valueText,
  whyEnded
} from "./words"

const run = (over: Partial<Run> = {}): Run => ({
  id: RunIdSchema.make("run-1"),
  tenant: TenantIdSchema.make("acme"),
  agentId: "refund-agent",
  status: "running",
  startedAt: "2026-12-23T10:00:00.000Z",
  requester: "bob",
  summary: {},
  ...over
})

describe("words", () => {
  it("counts one thing as one", () => {
    expect([count(0, "tool"), count(1, "tool"), count(2, "tool")]).toEqual(["0 tools", "1 tool", "2 tools"])
    expect(count(2, "reply", "replies")).toBe("2 replies")
  })
  it("shows a long text by its first line", () => {
    expect(firstLine("\n  Say what is out.\nLook at every shelf.")).toBe("Say what is out.")
    expect(firstLine("x".repeat(500))).toHaveLength(160)
    expect(firstLine("")).toBe("")
  })
  it("reads field names of either style", () => {
    expect(["orderId", "order_id", "amount", "line.unit-price"].map(fieldText)).toEqual([
      "Order id",
      "Order id",
      "Amount",
      "Line unit price"
    ])
    expect(fieldText("_")).toBe("_") // nothing to say it with, so as it is
  })
  it("shows cents only when there are any", () => {
    expect(amountText(940)).toBe("940")
    expect(amountText(35.5)).toMatch(/^35[.,]50$/)
    expect(amountText(35.50519)).toMatch(/^35[.,]50519$/) // never rounded: it is what gets approved
  })
  it("writes only the amount as one: another number may be an id or a year", () => {
    expect(valueText("amount", 1234.5)).toBe(amountText(1234.5))
    expect(valueText("year", 2026)).toBe("2026")
    expect(valueText("orderNumber", 1234567)).toBe("1234567")
    expect(valueText("item", "I-1")).toBe("I-1")
    expect(aboutRun({ ...run(), about: { year: 2026, amount: 0 } })).toBe("Year: 2026 · Amount: 0")
  })
  it("says a status, and why a run ended when the status does not", () => {
    expect(statusText("waiting_input")).toBe("waiting for an answer")
    expect(statusText("queued")).toBe("waiting for its turn")
    expect(statusText("step_limit")).toBe("step limit")
    expect(whyEnded(run())).toBeUndefined()
    expect(whyEnded(run({ status: "succeeded", outcome: "succeeded" }))).toBeUndefined()
    expect(whyEnded(run({ status: "failed", outcome: "step_limit" }))).toBe("step limit")
  })
  it("tells runs apart by what they were started with", () => {
    // The versions it is held to say nothing to a person.
    expect(aboutRun(run({ summary: { spec: "sha256:97e6", job: "sha256:3023" } }))).toBe("")
    expect(aboutRun({ ...run(), about: { message: "how can you help me?" } })).toBe("how can you help me?")
    expect(aboutRun({ ...run(), about: { orderId: "order-1", amount: 12, urgent: true } }))
      .toBe("Order id: order-1 · Amount: 12 · Urgent: yes")
  })
  it("calls a run by its job, a member and a trial by the agent, and an id it does not know as it is", () => {
    const jobs = [{ id: "trip-chat", name: "Plan a trip" }]
    const unique = "83b306b1-6aa7-489b-8a3f-e4eecb1c3f30"
    const named = (id: string, over: Partial<Run> = {}) => runName(run({ id: RunIdSchema.make(id), ...over }), jobs)
    expect(named(`run-trip-chat-${unique}`)).toEqual({ name: "Plan a trip", mark: "83b306b1" })
    expect(named(`run-other-${unique}`)).toEqual({ name: "other", mark: "83b306b1" }) // a job that is gone
    expect(named(`run-trip-chat-${unique}.2.0`, { parent: RunIdSchema.make(`run-trip-chat-${unique}`) }))
      .toEqual({ name: "refund-agent", mark: "83b306b1.2.0" })
    expect(named(`trial-refund-agent-${unique}`)).toEqual({ name: "refund-agent", mark: "83b306b1" })
    expect(named("run-1")).toEqual({ name: "run-1" })
  })
  it("names what a key is for, and leaves a name it does not know", () => {
    expect(slotText("llm.anthropic.apiKey")).toBe("Model key: Anthropic")
    expect(slotText("llm.mistral.apiKey")).toBe("Model key: mistral")
    expect(slotText("db.shop.url")).toBe("Database login: shop")
    expect(slotText("mcp.fake-kb.password")).toBe("Catalog server fake-kb: password")
    expect(slotText("other")).toBe("other")
  })

  it("say what an installed server can get to and use", () => {
    const usual = { network: "closed", memoryMb: 256, cpus: 0.5 } as const
    expect(reachText(usual)).toBe("the platform's workers and the other installed servers: no internet and no database")
    expect(reachText({ ...usual, network: "open" })).toMatch(/^the internet, and any other system/)
    expect(reachText({ ...usual, network: "platform" })).toMatch(/with its database, and the internet$/)
    expect(shareText(usual)).toBe("256 MB of memory and 50% of a processor. It cannot write to its disk.")
    expect(shareText({ ...usual, memoryMb: 1024, cpus: 1 })).toMatch(/^1024 MB of memory and one processor\./)
    expect(shareText({ ...usual, cpus: 1.5 })).toMatch(/ and 1\.5 processors\./)
  })
  it("say how a server stands on each machine, and on how many it runs", () => {
    const up: HostInstall = { host: "a", phase: "ready", steps: [], healthy: true }
    const failed: HostInstall = { host: "b", phase: "failed", steps: [], detail: "image: no such image" }
    const away: HostInstall = { ...up, host: "c", away: true }
    expect([up, failed, away, { ...up, healthy: false }].map(machineText)).toEqual([
      "a: installed",
      "b: install failed: image: no such image",
      "c: nothing heard of this machine",
      "a: not answering"
    ])
    expect(installText({ phase: "installing" })).toBe("installing")
    expect(partlyInstalled([up, failed, away])).toBe("installed on 1 of 3 machines")
    // On all of them, on none, or where no machine is known, there is nothing more to say.
    expect([[up, { ...up, host: "d" }], [failed], []].map((hosts) => partlyInstalled(hosts))).toEqual([
      undefined,
      undefined,
      undefined
    ])
  })
  it("reads the common cron lines", () => {
    expect([
      "0 2 * * *",
      "30 9 * * 1-5",
      "0 9 * * 1",
      "0 9 * * 0",
      "0 9 * * 7",
      "15 * * * *",
      "*/10 * * * *",
      "0 6 1 * *"
    ].map(cronText)).toEqual([
      "every day at 02:00",
      "Monday to Friday at 09:30",
      "every Monday at 09:00",
      "every Sunday at 09:00",
      "every Sunday at 09:00",
      "every hour at 15 minutes past",
      "every 10 minutes",
      "on day 1 of every month at 06:00"
    ])
  })
  it("does not guess at the others", () => {
    // Said wrongly, a schedule is worse than a cron line.
    for (
      const cron of [
        "0 9 1 * 1",
        "0 9 * 6 *",
        "0 9,17 * * *",
        "0 9-17 * * *",
        "*/10 9 * * *",
        "*/10 * * * 1",
        "0 * * * 1",
        "0 9 * * 1,3",
        "0 0 9 * * *",
        ""
      ]
    ) expect(cronText(cron), cron).toBeUndefined()
    expect(scheduleText({ cron: "0 9 1 * 1", timezone: "Europe/Rome", overlap: "skip" })).toBe(
      "cron 0 9 1 * 1 (Europe/Rome)"
    )
  })
  it("reads an interval", () => {
    expect(scheduleText({ every: "1d", overlap: "skip" })).toBe("every day")
    expect(scheduleText({ every: "15m", overlap: "skip" })).toBe("every 15 minutes")
    expect(scheduleText({ every: "PT5M", overlap: "skip" })).toBe("every PT5M")
  })

  it("say why a card could not be read, and what to do about it", () => {
    const said = (reason: Parameters<typeof cardFailureText>[0]["reason"], status?: number) =>
      cardFailureText({ ok: false, reason, ...(status === undefined ? {} : { status }) })
    const every = CardFailureSchema.literals.map((reason) => said(reason))
    expect(new Set(every).size).toBe(every.length)
    for (const text of every) expect(text).toMatch(/^[A-Z].*\.$/)
    expect(said("unanswered")).toBe(
      "No worker of your organization took this up within 40 seconds. Ask whoever runs them."
    )
    expect(said("refused", 401)).toMatch(/401: it wants a token, or the one chosen is wrong/)
    expect(said("refused", 403)).toMatch(/403: it wants a token/)
    expect(said("refused", 404)).toMatch(/404: there is no card at this address/)
    expect(said("refused", 302)).toMatch(/302: it sends elsewhere, which is not followed/)
    expect(said("refused", 429)).toMatch(/429: it has had too many calls/)
    expect(said("refused", 503)).toMatch(/503: it has a fault of its own/)
    expect(said("refused", 418)).toMatch(/418 instead of its card/)
    expect(said("blocked_address")).toContain("REST_INTERNAL_HOSTS")
  })
  it("say what may be sent to a remote agent, and how long it may take", () => {
    expect(PeerClassificationSchema.literals.map(classificationText)).toEqual([
      "public: only what anyone may see",
      "internal: what is for your organization",
      "confidential: what only some of your people may see",
      "restricted: your most sensitive, and no agent of low trust may ask it"
    ])
    expect([30, 60, 90, 600, 3600, 5400, 86_400].map(durationText)).toEqual([
      "30 seconds",
      "1 minute",
      "1 minute 30 seconds",
      "10 minutes",
      "1 hour",
      "1 hour 30 minutes",
      "24 hours"
    ])
  })
})
