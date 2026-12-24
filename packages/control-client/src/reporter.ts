import {
  type AgentRegistration,
  type ApprovalRecord,
  type AuditEntry,
  type AuditRecord,
  type RunEvent,
  type RunUpdate,
  toApproval,
  toRun,
  TurnSchema
} from "@agent-platform/contracts"
import { Schema } from "effect"

// What a worker says to the control API's internal ingest endpoints. The report shapes come from the shared contracts.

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
    return res
  }
  return {
    /** A run's first report. An answer that is not one fails the call: a run never starts without a yes. */
    turn: async (u: RunUpdate, signal?: AbortSignal) =>
      Schema.decodeUnknownSync(TurnSchema)(await (await post("/runs/turn", toRun(u), signal)).json()).granted,
    run: (u: RunUpdate, signal?: AbortSignal) => post("/runs", toRun(u), signal),
    audit: (e: AuditRecord, signal?: AbortSignal) =>
      post("/audit", { ...e, ts: new Date().toISOString() } satisfies AuditEntry, signal),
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
): Promise<{ readonly current: boolean }> {
  const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal/agents`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-token": token },
    body: JSON.stringify(registration),
    signal
  }))
  if (!res.ok) throw new Error(`agent registration failed: ${res.status}`)
  // An API of before this was said answers without it.
  const answer = await res.json().catch(() => undefined) as { current?: unknown } | undefined
  return { current: answer?.current !== false }
}
