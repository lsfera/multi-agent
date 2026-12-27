import { type ApprovalRecord, type ApprovalSchema, type RunSchema, type RunUpdate } from "./index"

/** A run's report as the control API takes it, whoever sends it: over HTTP or straight to the store. */
export const toRun = (u: RunUpdate): typeof RunSchema.Encoded => ({
  id: u.runId,
  tenant: u.tenant,
  agentId: u.agentId,
  status: u.status,
  outcome: u.outcome,
  startedAt: u.startedAt,
  requester: u.requester,
  summary: u.summary,
  ...(u.trial ? { trial: true } : {}),
  ...(u.parent ? { parent: u.parent } : {})
})
export const toApproval = (a: ApprovalRecord): typeof ApprovalSchema.Encoded => ({
  id: a.id,
  runId: a.runId,
  tenant: a.tenant,
  requester: a.requester,
  amount: a.amount,
  status: "pending",
  tool: a.tool,
  toolDescription: a.toolDescription,
  summary: a.summary,
  ...(a.waitMs === undefined ? {} : { waitMs: a.waitMs })
})
