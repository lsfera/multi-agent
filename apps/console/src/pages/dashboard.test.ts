import { type Dashboard, RunOutcomeSchema } from "@agent-platform/contracts"
import { describe, expect, it } from "vitest"
import { approvalSeries, endOf, endSeries, endsOf, outcomesText, slotNames, successOf } from "./dashboard"

const slot = (at: string, over: Partial<Dashboard["slots"][number]> = {}): Dashboard["slots"][number] => ({
  at,
  ends: {},
  inputTokens: 0,
  outputTokens: 0,
  approvals: { asked: 0, approved: 0, rejected: 0, expired: 0 },
  ...over
})
const board = (slots: Dashboard["slots"], step: Dashboard["step"] = "day"): Dashboard => ({
  period: "7d",
  step,
  slots,
  total: slots[0]!,
  jobs: [],
  agents: [],
  models: []
})

describe("how runs ended", () => {
  it("puts every outcome in its group, and one it does not know with those to look at", () => {
    const of = (end: string) => RunOutcomeSchema.literals.filter((o) => endOf(o) === end)
    expect(of("succeeded")).toEqual(["succeeded"])
    expect(of("stopped")).toEqual(["rejected", "approval_timeout", "input_timeout", "cancelled", "would_write"])
    expect(of("wrong")).toEqual(["denied", "escalated", "parked", "step_limit", "budget_exceeded", "unrecorded"])
    expect(endOf("failed")).toBe("wrong")
    expect(endOf("of_a_later_version")).toBe("wrong")
    expect(endsOf({ succeeded: 3, rejected: 1, cancelled: 1, open: 2 }))
      .toEqual({ succeeded: 3, stopped: 2, wrong: 0, open: 2 })
  })
  it("says what part succeeded of those that ended, never all or none when it was not", () => {
    expect(successOf({ open: 4 })).toBeUndefined()
    expect(successOf({ succeeded: 3, escalated: 1, open: 9 })).toBe(75)
    expect(successOf({ succeeded: 9999, escalated: 1 })).toBe(99)
    expect(successOf({ succeeded: 1, escalated: 9999 })).toBe(1)
    expect(outcomesText({ open: 20, rejected: 2, succeeded: 12, parked: 0 })).toBe(
      "12 succeeded, 2 rejected, 20 not ended"
    )
  })
  it("draws only what there is, and an empty chart when there is nothing", () => {
    const names = (d: Dashboard) => endSeries(d).map((s) => s.name)
    expect(names(board([slot("2026-12-26T00:00:00Z", { ends: { succeeded: 1, denied: 2 } })])))
      .toEqual(["Succeeded", "Went wrong"])
    expect(names(board([slot("2026-12-26T00:00:00Z")]))).toEqual(["Succeeded"])
  })
  it("counts as waiting the approvals that nobody has answered and whose run goes on", () => {
    const approvals = { asked: 6, approved: 2, rejected: 1, expired: 1 }
    expect(approvalSeries(board([slot("2026-12-26T00:00:00Z", { approvals })])).map((s) => [s.name, s.values[0]]))
      .toEqual([["Approved", 2], ["Rejected", 1], ["Nobody answered", 1], ["Still waiting", 2]])
  })
})

it("names a slot by its hour, day or month, and says of the last that it is not over", () => {
  // The start of a day where the reader is, as the API is told their time zone.
  const at = (month: number, day: number, hour = 0) => new Date(2026, month - 1, day, hour).toISOString()
  expect(slotNames(board([slot(at(12, 26)), slot(at(12, 27))]), "en-GB"))
    .toEqual([{ axis: "26 Dec", full: "Sat 26 Dec" }, { axis: "27 Dec", full: "Sun 27 Dec, so far" }])
  expect(slotNames(board([slot(at(11, 1)), slot(at(12, 1))], "month"), "en-GB"))
    .toEqual([{ axis: "Nov", full: "November 2026" }, { axis: "Dec", full: "December 2026, so far" }])
  expect(slotNames(board([slot(at(12, 27, 9)), slot(at(12, 27, 10))], "hour"), "en-GB").map((s) => s.axis))
    .toEqual(["09:00", "10:00"])
})
