import { ApplicationFailure } from "@temporalio/activity";
import { descriptorHash, type AgentRegistry } from "./registry";
import type {
  AgentDeclaration, ApprovalNotifier, ApprovalRecord, Args, AuditRecord, Brain, PolicyDecision,
  PolicyPort, PolicyRequest, Reporter, RunUpdate, StepRecord,
} from "./types";

export interface RuntimeDeps {
  registry: AgentRegistry;
  policy: PolicyPort;
  brain: Brain;
  reporter: Reporter;
  notifier?: ApprovalNotifier;
}

export const POLICY_VIOLATION = "PolicyViolation";

const amountOf = (args: Args, field?: string): number => {
  const v = field ? args[field] : undefined;
  return typeof v === "number" ? Math.round(v) : 0;
};
const summaryOf = (args: Args, fields: string[] = []): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  for (const f of fields) { const v = args[f]; if (typeof v === "string" || typeof v === "number") out[f] = v; }
  return out;
};

export function createRuntimeActivities(d: RuntimeDeps) {
  const policyRequest = (agentId: string, tool: string, args: Args, budgetRemainingPct: number): PolicyRequest => {
    const { descriptor } = d.registry.tool(agentId, tool);
    return {
      agent: d.registry.agent(agentId), tool: descriptor, descriptorHash: descriptorHash(descriptor),
      amount: amountOf(args, descriptor.amountField), budgetRemainingPct,
    };
  };

  return {
    loadAgent: async (agentId: string): Promise<AgentDeclaration> => d.registry.agent(agentId),

    nextStep: (ctx: { agentId: string; input: Args; step: number; history: StepRecord[] }) => d.brain.next(ctx),

    checkPolicy: async (r: { agentId: string; tool: string; args: Args; budgetRemainingPct: number }): Promise<PolicyDecision> =>
      d.policy.decide(policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct)),

    requestApproval: async (r: {
      approvalId: string; runId: string; tenant: string; requester: string; agentId: string; tool: string; args: Args;
    }): Promise<void> => {
      const { descriptor } = d.registry.tool(r.agentId, r.tool);
      const record: ApprovalRecord = {
        id: r.approvalId, runId: r.runId, tenant: r.tenant, requester: r.requester, agentId: r.agentId,
        tool: r.tool, toolDescription: descriptor.description,
        amount: amountOf(r.args, descriptor.amountField), summary: summaryOf(r.args, descriptor.summaryFields),
      };
      await d.reporter.approval(record);
      await d.notifier?.requested(record);
    },

    /** The last gate: policy is checked again here, so no tool runs without an allow (or a granted approval). */
    callTool: async (r: {
      agentId: string; tool: string; args: Args; runId: string; tenant: string; idempotencyKey: string;
      approved: boolean; budgetRemainingPct: number;
    }): Promise<Record<string, unknown>> => {
      const { impl } = d.registry.tool(r.agentId, r.tool);
      const allowed = await d.policy.isAllowed(policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct), r.approved);
      if (!allowed) throw ApplicationFailure.nonRetryable(`policy does not allow ${r.tool}`, POLICY_VIOLATION);
      return impl(r.args, { runId: r.runId, tenant: r.tenant, idempotencyKey: r.idempotencyKey });
    },

    describeTool: async (r: { agentId: string; tool: string; args: Args }) => {
      const { descriptor } = d.registry.tool(r.agentId, r.tool);
      return { sideEffect: descriptor.sideEffect, summary: summaryOf(r.args, descriptor.summaryFields) };
    },

    report: (u: RunUpdate) => d.reporter.run(u),
    audit: (e: AuditRecord) => d.reporter.audit(e),
  };
}
export type RuntimeActivities = ReturnType<typeof createRuntimeActivities>;
