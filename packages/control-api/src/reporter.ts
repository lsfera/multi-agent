import type { AgentRegistration, ApprovalRecord, AuditRecord, RunEvent, RunUpdate } from "@agent-platform/contracts"
import { Effect } from "effect"
import { nowIso } from "./clock"
import type { Store } from "./store"
import type { Agent, Approval, AuditEntry, Run } from "./types"

// Adapters for the runtime's Reporter port. The report shapes come from the shared contracts.

const toRun = (u: RunUpdate): Run => ({
  id: u.runId,
  tenant: u.tenant,
  agentId: u.agentId,
  status: u.status,
  outcome: u.outcome,
  startedAt: u.startedAt,
  requester: u.requester,
  summary: u.summary
})
const toApproval = (a: ApprovalRecord): Approval => ({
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
 * In-process: the runtime writes straight to the store (tests, single-process dev).
 * This is an edge bridge to the runtime's promise-based reporter adapter, so it is the one place that runs the store's Effects.
 */
export function storeReporter(store: Store) {
  return {
    run: (u: RunUpdate) => Effect.runPromise(store.upsertRun(toRun(u))),
    audit: (e: AuditRecord) => Effect.runPromise(Effect.flatMap(nowIso, (ts) => store.appendAudit({ ...e, ts }))),
    event: (e: RunEvent) => Effect.runPromise(store.appendRunEvent(e)),
    // activity retries must not reopen a decided approval
    approval: (a: ApprovalRecord) => Effect.runPromise(Effect.asVoid(store.insertApprovalIfAbsent(toApproval(a))))
  }
}

/** Over HTTP to the control API's internal ingest endpoints (the deployed shape). */
export function httpReporter(
  baseUrl: string,
  token: string,
  fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch
) {
  const post = async (path: string, body: unknown) => {
    const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-token": token },
      body: JSON.stringify(body)
    }))
    if (!res.ok) throw new Error(`ingest ${path} failed: ${res.status}`)
  }
  return {
    run: (u: RunUpdate) => post("/runs", toRun(u)),
    audit: (e: AuditRecord) => post("/audit", { ...e, ts: new Date().toISOString() } satisfies AuditEntry),
    event: (e: RunEvent) => post("/events", e),
    approval: (a: ApprovalRecord) => post("/approvals", toApproval(a))
  }
}

/** The registration shape (and the runtime's readonly declaration) as a stored agent, in plain copies. */
export function toAgent({ tenant, spec: _, ...d }: AgentRegistration): Agent {
  const tools = d.tools.map((t): Agent["tools"][number] => ({
    ...t,
    summaryFields: t.summaryFields && [...t.summaryFields]
  }))
  return {
    ...d,
    tenant,
    tools,
    limits: { maxSteps: d.limits.maxSteps, approvalTimeoutMs: d.limits.approvalTimeoutMs },
    capabilities: d.capabilities ? [...d.capabilities] : [...new Set(d.tools.map((t) => t.capability))]
  }
}

/** Makes an agent declaration visible in the console for a tenant (in-process: tests, single-process dev). */
export function registerAgent(store: Store, tenant: string, declaration: Omit<AgentRegistration, "tenant">) {
  return store.upsertAgent(toAgent({ ...declaration, tenant }))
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
