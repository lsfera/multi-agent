import type { MemoryStore } from "@agent-platform/control-api";
import type { AuditEntry, Ports } from "./types";

// Replaces the mock approval service with the console path: approvals and audit entries go to the
// control API's store, a person decides in the console, and the API signals the workflow.
export function consolePorts(base: Ports, store: MemoryStore, opts: { tenant: string; requester: string }): Ports {
  return {
    ...base,
    approvals: {
      request: async ({ workflowId, amount }) => {
        await store.upsertRun({
          id: workflowId, tenant: opts.tenant, agentId: "refund-agent", status: "waiting_approval",
          startedAt: new Date().toISOString(), requester: opts.requester, summary: { amount },
        });
        await store.upsertApproval({
          id: `appr-${workflowId}`, runId: workflowId, tenant: opts.tenant,
          requester: opts.requester, amount, status: "pending",
        });
      },
    },
    audit: {
      record: async (e: AuditEntry) => {
        await base.audit.record(e);
        await store.appendAudit({ runId: e.runId, ts: new Date().toISOString(), step: e.step, outcome: e.outcome });
      },
    },
  };
}
