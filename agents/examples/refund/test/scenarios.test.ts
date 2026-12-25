// DRAFT acceptance scenarios for docs/use-case-01.md, now running on the generic runtime.
// Against a real Temporal server, started by the harness.
import { reporterLayerFromPromises } from "@agent-platform/arc-runtime"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createMocks, defaultFaults, type Faults } from "../src/mocks"
import { result, startRuntime } from "./harness"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function setup(overrides: Partial<Faults> = {}, atMostOnce = false) {
  const faults = { ...defaultFaults(), ...overrides }
  let mocks!: ReturnType<typeof createMocks>
  const rt = await startRuntime((client) => {
    mocks = createMocks(client, faults)
    return { ...mocks, atMostOnce, reporter: reporterLayerFromPromises(mocks.reporter) }
  })
  cleanups.push(rt.close)
  // A decision sent before the run asks for it is ignored, as a stale one is, so a test that answers must see it ask. How
  // long that takes depends on the machine.
  const waiting = (h: { workflowId: string }) =>
    vi.waitFor(
      () => expect(mocks.state.runs.filter((r) => r.runId === h.workflowId).at(-1)?.status).toBe("waiting_approval"),
      { timeout: 20_000, interval: 25 }
    )
  return { faults, mocks, start: rt.start, restartWorker: rt.restartWorker, waiting }
}

describe("use case 01: refund agent", () => {
  it("1 happy path: approved, one refund, audit trail", async () => {
    const t = await setup()
    const r = await result(await t.start())
    expect(r.status).toBe("succeeded")
    expect(t.mocks.state.refunds.size).toBe(1)
    expect(t.mocks.state.audit.map((a) => a.step)).toContain("approval.granted")
  }, 30_000)

  it("2 approval rejected: no refund", async () => {
    const t = await setup({ approval: "reject" })
    expect((await result(await t.start())).status).toBe("rejected")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("3 approval never answers: timeout, no refund", async () => {
    const t = await setup({ approval: "never" })
    expect((await result(await t.start({ approvalTimeoutMs: 500 }))).status).toBe("approval_timeout")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("4 policy denies the write tool: no refund", async () => {
    const t = await setup({ orderAmount: 5000 })
    expect((await result(await t.start())).status).toBe("denied")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  // 5, a policy engine that never answers, is in timeskipping.test.ts: it is asked again for some minutes.

  it("6 worker killed during the approval wait: resumes and completes once", async () => {
    const t = await setup({ approval: "never" })
    const h = await t.start()
    await t.waiting(h)
    await t.restartWorker()
    await h.signal("approval", { approvalId: `appr-${h.workflowId}-1`, approved: true, approver: "mock-approver" })
    expect((await result(h)).status).toBe("succeeded")
    expect(t.mocks.state.refunds.size).toBe(1)
  }, 40_000)

  it("7 crash after payment succeeded but before the step was recorded: one refund", async () => {
    const t = await setup({ loseResponseTimes: 1 })
    expect((await result(await t.start())).status).toBe("succeeded")
    expect(t.mocks.state.refunds.size).toBe(1)
  }, 30_000)

  it("8 payment times out after success twice: retry returns the original result, one refund", async () => {
    const t = await setup({ loseResponseTimes: 2 })
    expect((await result(await t.start())).status).toBe("succeeded")
    expect(t.mocks.state.refunds.size).toBe(1)
  }, 30_000)

  it("9 payments API down: bounded retries, escalated to a human queue", async () => {
    const t = await setup({ paymentsDown: true })
    expect((await result(await t.start())).status).toBe("escalated")
    expect(t.mocks.state.refunds.size).toBe(0)
    expect(t.mocks.state.asked.payments).toBe(3)
  }, 30_000)

  it("10 model unavailable: asked three times, then the run is parked", async () => {
    const t = await setup({ modelDown: true })
    expect((await result(await t.start())).status).toBe("parked")
    expect(t.mocks.state.asked.model).toBe(3)
  }, 30_000)

  it("a model's answer that cannot be recorded for some seconds is kept, not paid for again", async () => {
    const t = await setup({ recordsLost: { kind: "model", times: 2 } })
    expect((await result(await t.start())).status).toBe("succeeded")
    const { asked, record } = t.mocks.state
    // The three steps of the script, each asked for and recorded once.
    expect(asked.model).toBe(3)
    expect(record.filter((e) => e.kind === "model").map((e) => e.step)).toEqual([0, 1, 2])
  }, 30_000)

  it.each(["tool_call", "tool_result"] as const)(
    "a control API that is away for some seconds at a call's %s ends no run, and one refund is made",
    async (kind) => {
      const t = await setup({ recordsLost: { kind, times: 4 } })
      expect((await result(await t.start())).status).toBe("succeeded")
      expect(t.mocks.state.refunds.size).toBe(1)
    },
    30_000
  )

  it("11 runaway loop: step limit ends the run", async () => {
    const t = await setup({ runawayModel: true })
    expect((await result(await t.start())).status).toBe("step_limit")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("13 late or duplicate approval for another request is ignored: no refund, the run times out", async () => {
    const t = await setup({ approval: "never" })
    const h = await t.start({ approvalTimeoutMs: 2000 })
    await t.waiting(h) // on appr-<run>-1
    await h.signal("approval", { approvalId: `appr-${h.workflowId}-0`, approved: true, approver: "late-duplicate" })
    await h.signal("approval", { approvalId: "appr-other-run-1", approved: true, approver: "wrong-run" })
    expect((await result(h)).status).toBe("approval_timeout")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("12 kill switch during the wait: cancelled, no refund", async () => {
    const t = await setup({ approval: "never" })
    const h = await t.start()
    await t.waiting(h)
    await h.signal("kill")
    expect((await result(h)).status).toBe("cancelled")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it(
    "14 approval waived for the write tool (scheduled run of an admitted job): refund without a human, waiver audited",
    async () => {
      const t = await setup({ approval: "never" }) // nobody would ever answer
      expect((await result(await t.start({ approvalWaivers: ["payments.refund"] }))).status).toBe("succeeded")
      expect(t.mocks.state.refunds.size).toBe(1)
      const steps = t.mocks.state.audit.map((a) => a.step)
      expect(steps).toContain("approval.waived")
      expect(steps).not.toContain("approval.requested")
    },
    30_000
  )

  it.each(["model", "policy"] as const)(
    "16 killed while the %s decides on a refund nobody has to approve: cancelled, no refund",
    async (by) => {
      let started!: (h: { signal: (name: string) => Promise<void> }) => void
      const run = new Promise<{ signal: (name: string) => Promise<void> }>((resolve) => (started = resolve))
      const t = await setup({ whileDeciding: { by, run: async () => (await run).signal("kill") } })
      const h = await t.start({ approvalWaivers: ["payments.refund"] })
      started(h)
      expect((await result(h)).status).toBe("cancelled")
      expect(t.mocks.state.refunds.size).toBe(0)
      expect(t.mocks.state.audit.map((a) => a.step)).not.toContain("tool:payments.refund")
    },
    30_000
  )

  it("15 a waiver for another tool changes nothing: the refund still waits for a human", async () => {
    const t = await setup({ approval: "never" })
    expect((await result(await t.start({ approvalWaivers: ["orders.get"], approvalTimeoutMs: 500 }))).status).toBe(
      "approval_timeout"
    )
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("17 a write that cannot be repeated safely is called once: a lost answer goes to a person", async () => {
    const t = await setup({ loseResponseTimes: 1 }, true) // the same loss scenario 7 gets through by retrying
    expect((await result(await t.start())).status).toBe("escalated")
    expect(t.mocks.state.refunds.size).toBe(1)
    expect(t.mocks.state.audit.filter((a) => a.step === "tool:payments.refund").map((a) => a.outcome)).toEqual([
      "escalated"
    ])
  }, 30_000)

  it("18 and its approval is never waived", async () => {
    const t = await setup({ approval: "never" }, true)
    const run = await t.start({ approvalWaivers: ["payments.refund"], approvalTimeoutMs: 500 })
    expect((await result(run)).status).toBe("approval_timeout")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)

  it("16 a waiver does not lift the hard cap: over the limit is denied", async () => {
    const t = await setup({ orderAmount: 5000 })
    expect((await result(await t.start({ approvalWaivers: ["payments.refund"] }))).status).toBe("denied")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 30_000)
})
