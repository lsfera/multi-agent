import type { Run } from "../src"

// What a report does to a run already known. The same table holds `applyReport` (pure), the memory store and
// PostgreSQL, so the rule cannot drift between them.
export interface ReportCase {
  name: string
  /** The run on record before the report; none for a first report. */
  known?: Partial<Run>
  report: Partial<Run>
  /** Whether the store says it wrote. */
  written: boolean
  /** The run afterwards, as far as these fields. */
  after: Partial<Run>
}

export const reportCases: ReadonlyArray<ReportCase> = [
  {
    name: "a first report is kept as it is",
    report: { status: "running" },
    written: true,
    after: { status: "running" }
  },
  {
    name: "a running run follows its report",
    known: { status: "running" },
    report: { status: "running", summary: { orderId: "o-2" }, startedAt: "2026-12-12T11:00:00.000Z" },
    written: true,
    after: { summary: { orderId: "o-2" }, startedAt: "2026-12-12T11:00:00.000Z" }
  },
  {
    name: "a run that waited for its turn begins",
    known: { status: "queued" },
    report: { status: "running" },
    written: true,
    after: { status: "running" }
  },
  {
    name: "a run that has begun is not made to wait again, as its first activity tried twice would",
    known: { status: "running", summary: { orderId: "o-1" } },
    report: { status: "queued", summary: { orderId: "o-2" } },
    written: false,
    after: { status: "running", summary: { orderId: "o-1" } }
  },
  {
    name: "a run may end",
    known: { status: "running" },
    report: { status: "succeeded", outcome: "done" },
    written: true,
    after: { status: "succeeded", outcome: "done" }
  },
  {
    name: "an ended run is not reopened",
    known: { status: "succeeded", outcome: "done" },
    report: { status: "running" },
    written: false,
    after: { status: "succeeded", outcome: "done" }
  },
  {
    name: "the same end again is accepted",
    known: { status: "failed", outcome: "escalated" },
    report: { status: "failed", outcome: "escalated" },
    written: true,
    after: { status: "failed", outcome: "escalated" }
  },
  {
    name: "another end does not replace one",
    known: { status: "failed", outcome: "escalated" },
    report: { status: "failed", outcome: "other" },
    written: false,
    after: { status: "failed", outcome: "escalated" }
  },
  {
    name: "who asked, the agent, the lead and the trial flag stay as first reported",
    known: { requester: "dave", agentId: "refund-agent", trial: true },
    report: { requester: "mallory", agentId: "other-agent", trial: false, status: "running" },
    written: true,
    after: { requester: "dave", agentId: "refund-agent", trial: true }
  }
]
