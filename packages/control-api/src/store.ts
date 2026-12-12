import type { Agent, Approval, AuditEntry, Run, TenantSettings } from "./types";

// Storage port. The in-memory adapter is for dev and tests; a Postgres adapter comes later.
export interface Store {
  listRuns(tenant: string): Promise<Run[]>;
  getRun(id: string): Promise<Run | undefined>;
  upsertRun(run: Run): Promise<void>;
  listAudit(runId: string): Promise<AuditEntry[]>;
  appendAudit(entry: AuditEntry): Promise<void>;
  listApprovals(tenant: string, status?: Approval["status"]): Promise<Approval[]>;
  getApproval(id: string): Promise<Approval | undefined>;
  upsertApproval(a: Approval): Promise<void>;
  /** Atomic compare-and-set: records the decision only if the approval is still pending. Returns false otherwise. */
  decideApproval(decided: Approval): Promise<boolean>;
  listAgents(tenant: string): Promise<Agent[]>;
  upsertAgent(a: Agent): Promise<void>;
  getSettings(tenant: string): Promise<TenantSettings>;
  putSettings(s: TenantSettings): Promise<void>;
}

export class MemoryStore implements Store {
  runs = new Map<string, Run>();
  audit: AuditEntry[] = [];
  approvals = new Map<string, Approval>();
  agents: Agent[] = [];
  settings = new Map<string, TenantSettings>();

  async listRuns(tenant: string) {
    return [...this.runs.values()].filter((r) => r.tenant === tenant)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  }
  async getRun(id: string) { return this.runs.get(id); }
  async upsertRun(run: Run) { this.runs.set(run.id, run); }
  async listAudit(runId: string) { return this.audit.filter((a) => a.runId === runId); }
  async appendAudit(entry: AuditEntry) { this.audit.push(entry); }
  async listApprovals(tenant: string, status?: Approval["status"]) {
    return [...this.approvals.values()].filter((a) => a.tenant === tenant && (!status || a.status === status));
  }
  async getApproval(id: string) { return this.approvals.get(id); }
  async decideApproval(decided: Approval) {
    const current = this.approvals.get(decided.id);
    if (!current || current.status !== "pending") return false;
    this.approvals.set(decided.id, decided);
    return true;
  }
  async upsertApproval(a: Approval) { this.approvals.set(a.id, a); }
  async listAgents(tenant: string) { return this.agents.filter((a) => a.tenant === tenant); }
  async upsertAgent(a: Agent) {
    this.agents = [...this.agents.filter((x) => !(x.id === a.id && x.tenant === a.tenant)), a];
  }
  async getSettings(tenant: string) {
    return this.settings.get(tenant) ?? { tenant, separationOfDuties: true }; // safe default: on
  }
  async putSettings(s: TenantSettings) { this.settings.set(s.tenant, s); }
}

/** Demo data so the console has something to show in dev. Not used in tests unless asked. */
export function seedDemo(store: MemoryStore): void {
  const now = Date.now();
  const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
  const lookup = { name: "orders.get", description: "Read an order", sideEffect: "read" as const, classification: "internal", capability: "orders.read", summaryFields: ["orderId"] };
  const refund = { name: "payments.refund", description: "Refund an order payment", sideEffect: "write" as const, classification: "confidential", capability: "payments.refund", idempotent: true, summaryFields: ["orderId", "amount", "reason"], amountField: "amount" };
  store.agents.push(
    { id: "refund-agent", tenant: "acme", name: "Refund agent", description: "Refunds orders after approval", riskTier: "standard", capabilities: ["orders.read", "payments.refund"], tools: [lookup, refund], limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 } },
    { id: "triage-agent", tenant: "acme", name: "Ticket triage agent", description: "Reads orders to triage tickets", riskTier: "low_trust", capabilities: ["orders.read"], tools: [lookup], limits: { maxSteps: 4, approvalTimeoutMs: 3_600_000 } },
  );
  store.runs.set("run-1", { id: "run-1", tenant: "acme", agentId: "refund-agent", status: "waiting_approval", startedAt: iso(120_000), requester: "dave", summary: { orderId: "order-123", amount: 120 } });
  store.runs.set("run-2", { id: "run-2", tenant: "acme", agentId: "refund-agent", status: "succeeded", startedAt: iso(3_600_000), requester: "erin", summary: { orderId: "order-98", amount: 45 } });
  store.audit.push(
    { runId: "run-1", ts: iso(119_000), step: "policy.read", outcome: "allow" },
    { runId: "run-1", ts: iso(118_000), step: "approval.requested", outcome: "pending" },
    { runId: "run-2", ts: iso(3_599_000), step: "approval.granted", outcome: "approved" },
    { runId: "run-2", ts: iso(3_598_000), step: "payment", outcome: "refunded" },
  );
  store.approvals.set("appr-1", { id: "appr-1", runId: "run-1", tenant: "acme", requester: "dave", amount: 120, status: "pending", tool: "payments.refund", toolDescription: "Refund an order payment", summary: { orderId: "order-123", amount: 120, reason: "damaged item" } });
}
