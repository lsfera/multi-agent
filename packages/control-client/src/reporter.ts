import {
  type AgentRegistration,
  type ApprovalRecord,
  type ApprovalSchema,
  type AuditRecord,
  type RunEvent,
  type RunSchema,
  type RunUpdate
} from "@agent-platform/contracts"

// What a worker says to the control API's internal ingest endpoints. The report shapes come from the shared contracts.

/** A run's report as the API takes it. The API's own in-process reporter uses the same shape. */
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
  summary: a.summary
})

/**
 * Over HTTP to the control API's internal ingest endpoints (the deployed shape). Each call gives up after `timeoutMs`,
 * so a control API that hangs fails the call (and the activity retries) instead of holding the activity until Temporal's
 * timeout. Each call also takes the Effect's signal, so an interrupted activity cancels its report.
 * The audit timestamp is taken here because this is a promise-based edge, outside the Effect clock.
 */
export function httpReporter(
  baseUrl: string,
  token: string,
  fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch,
  timeoutMs = 10_000
) {
  const post = async (path: string, body: unknown, signal?: AbortSignal) => {
    const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-token": token },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    }))
    if (!res.ok) throw new Error(`ingest ${path} failed: ${res.status}`)
  }
  return {
    run: (u: RunUpdate, signal?: AbortSignal) => post("/runs", toRun(u), signal),
    audit: (e: AuditRecord, signal?: AbortSignal) =>
      post("/audit", { ...e, ts: new Date().toISOString() } satisfies AuditRecord & { ts: string }, signal),
    event: (e: RunEvent, signal?: AbortSignal) => post("/events", e, signal),
    approval: (a: ApprovalRecord, signal?: AbortSignal) => post("/approvals", toApproval(a), signal)
  }
}

/** Over HTTP: what a worker calls to announce its agent. The control API drops fields it does not need. */
export async function postAgentRegistration(
  baseUrl: string,
  token: string,
  registration: AgentRegistration,
  fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch,
  signal: AbortSignal = AbortSignal.timeout(10_000)
): Promise<void> {
  const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal/agents`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-token": token },
    body: JSON.stringify(registration),
    signal
  }))
  if (!res.ok) throw new Error(`agent registration failed: ${res.status}`)
}
