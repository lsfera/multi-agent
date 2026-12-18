import { describe, expect, it } from "vitest"
import type { Run } from "../src"
import { runId, tenantId } from "../src/domain/ids"
import { applyReport, isEnded } from "../src/domain/run"
import { reportCases } from "./run-report-cases"

const base = (over: Partial<Run>): Run => ({
  id: runId("run-1"),
  tenant: tenantId("acme"),
  agentId: "refund-agent",
  status: "running",
  startedAt: "2026-12-12T10:00:00.000Z",
  requester: "dave",
  summary: { orderId: "o-1" },
  ...over
})

describe("applyReport", () => {
  it.each(reportCases)("$name", ({ known, report, written, after }) => {
    const next = applyReport(known && base(known), base(report))
    expect(next !== undefined).toBe(written)
    expect(next ?? base(known ?? {})).toMatchObject(after)
  })

  it("never moves a run between tenants", () => {
    expect(applyReport(base({}), base({ tenant: tenantId("globex") }))).toBeUndefined()
  })

  it("knows which statuses have ended", () => {
    expect(["running", "waiting_approval"].some((s) => isEnded(s as Run["status"]))).toBe(false)
    expect(isEnded("succeeded") && isEnded("failed") && isEnded("cancelled")).toBe(true)
  })
})
