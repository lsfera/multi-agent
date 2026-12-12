import { Effect } from "effect";
import type { Store } from "./store";
import type { Agent, Approval, AuditEntry, Run } from "./types";

// Adapters for the runtime's Reporter port. Types are structural so the control API does not depend on the runtime.
interface RunUpdate { runId: string; tenant: string; agentId: string; requester: string; status: Run["status"]; outcome?: string; startedAt: string; summary: Run["summary"] }
interface AuditRecord { runId: string; step: string; outcome: string }
interface ApprovalRecord { id: string; runId: string; tenant: string; requester: string; tool: string; toolDescription: string; amount: number; summary: Record<string, string | number> }

const toRun = (u: RunUpdate): Run => ({
  id: u.runId, tenant: u.tenant, agentId: u.agentId, status: u.status, outcome: u.outcome,
  startedAt: u.startedAt, requester: u.requester, summary: u.summary,
});
const toApproval = (a: ApprovalRecord): Approval => ({
  id: a.id, runId: a.runId, tenant: a.tenant, requester: a.requester, amount: a.amount, status: "pending",
  tool: a.tool, toolDescription: a.toolDescription, summary: a.summary,
});

/**
 * In-process: the runtime writes straight to the store (tests, single-process dev).
 * This is an edge bridge to the runtime's promise-based reporter adapter, so it is the one place that runs the store's Effects.
 */
export function storeReporter(store: Store) {
  return {
    run: (u: RunUpdate) => Effect.runPromise(store.upsertRun(toRun(u))),
    audit: (e: AuditRecord) => Effect.runPromise(store.appendAudit({ ...e, ts: new Date().toISOString() })),
    // activity retries must not reopen a decided approval
    approval: (a: ApprovalRecord) => Effect.runPromise(Effect.asVoid(store.insertApprovalIfAbsent(toApproval(a)))),
  };
}

/** Over HTTP to the control API's internal ingest endpoints (the deployed shape). */
export function httpReporter(baseUrl: string, token: string, fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch) {
  const post = async (path: string, body: unknown) => {
    const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal${path}`, {
      method: "POST", headers: { "content-type": "application/json", "x-ingest-token": token }, body: JSON.stringify(body),
    }));
    if (!res.ok) throw new Error(`ingest ${path} failed: ${res.status}`);
  };
  return {
    run: (u: RunUpdate) => post("/runs", toRun(u)),
    audit: (e: AuditRecord) => post("/audit", { ...e, ts: new Date().toISOString() } satisfies AuditEntry),
    approval: (a: ApprovalRecord) => post("/approvals", toApproval(a)),
  };
}

/** Makes an agent declaration visible in the console for a tenant. */
type ReadonlyTool = Omit<Agent["tools"][number], "summaryFields"> & { readonly summaryFields?: readonly string[] };

/** Accepts the runtime's (readonly) declaration shape and stores plain copies. */
export function registerAgent(
  store: Store, tenant: string,
  d: { id: string; name: string; description: string; riskTier: string; capabilities?: readonly string[]; tools: readonly ReadonlyTool[]; limits: Agent["limits"] },
) {
  const tools = d.tools.map((t): Agent["tools"][number] => ({ ...t, summaryFields: t.summaryFields && [...t.summaryFields] }));
  return store.upsertAgent({ ...d, tenant, tools, capabilities: d.capabilities ? [...d.capabilities] : [...new Set(d.tools.map((t) => t.capability))] });
}
