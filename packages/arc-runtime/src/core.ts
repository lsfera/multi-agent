import { Effect, Schema } from "effect";
import { BrainFailed, InvalidRun, PolicyViolation, ToolFailed } from "./errors";
import { Brain, Notifier, Policy, Registry, Reporter } from "./services";
import { RunInputSchema, ProposalSchema } from "./schemas";
import { descriptorHash } from "./registry";
import type {
  AgentDeclaration, ApprovalRecord, Args, AuditRecord, PolicyDecision, PolicyRequest, Proposal, RunInput, RunUpdate, StepRecord,
} from "./types";

// Pure Effect programs: no I/O of their own, no runtime. Entrypoints (activities, tests) run them.

const amountOf = (args: Args, field?: string): number => {
  const v = field ? args[field] : undefined;
  return typeof v === "number" ? Math.round(v) : 0;
};
const summaryOf = (args: Args, fields: readonly string[] = []): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  for (const f of fields) { const v = args[f]; if (typeof v === "string" || typeof v === "number") out[f] = v; }
  return out;
};

const policyRequest = (agentId: string, tool: string, args: Args, budgetRemainingPct: number) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const { descriptor } = registry.tool(agentId, tool);
    return {
      agent: registry.agent(agentId), tool: descriptor, descriptorHash: descriptorHash(descriptor),
      amount: amountOf(args, descriptor.amountField), budgetRemainingPct,
    } satisfies PolicyRequest;
  });

/** Validates the run input and returns the agent declaration the workflow will follow. */
export const startRun = (raw: unknown): Effect.Effect<AgentDeclaration, InvalidRun, Registry> =>
  Effect.gen(function* () {
    const input = yield* Schema.decodeUnknown(RunInputSchema)(raw).pipe(
      Effect.mapError((e) => new InvalidRun({ reason: `invalid run input: ${e.message}` })),
    );
    const registry = yield* Registry;
    return yield* Effect.try({ try: () => registry.agent(input.agentId), catch: () => new InvalidRun({ reason: `unknown agent ${input.agentId}` }) });
  });

/** Asks the brain and validates what it proposed: a brain cannot hand the runtime a malformed step. */
export const nextStep = (ctx: { agentId: string; input: Args; step: number; history: StepRecord[] }): Effect.Effect<Proposal, BrainFailed, Brain> =>
  Effect.gen(function* () {
    const brain = yield* Brain;
    const raw = yield* brain.next(ctx);
    return yield* Schema.decodeUnknown(ProposalSchema)(raw).pipe(
      Effect.map((p) => p as Proposal),
      Effect.mapError((e) => new BrainFailed({ cause: `invalid proposal: ${e.message}` })),
    );
  });

export const checkPolicy = (r: { agentId: string; tool: string; args: Args; budgetRemainingPct: number }) =>
  Effect.gen(function* () {
    const policy = yield* Policy;
    const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct);
    return yield* policy.decide(req) satisfies Effect.Effect<PolicyDecision, unknown>;
  });

export const requestApproval = (r: {
  approvalId: string; runId: string; tenant: string; requester: string; agentId: string; tool: string; args: Args;
}) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const reporter = yield* Reporter;
    const notifier = yield* Notifier;
    const { descriptor } = registry.tool(r.agentId, r.tool);
    const record: ApprovalRecord = {
      id: r.approvalId, runId: r.runId, tenant: r.tenant, requester: r.requester, agentId: r.agentId,
      tool: r.tool, toolDescription: descriptor.description,
      amount: amountOf(r.args, descriptor.amountField), summary: summaryOf(r.args, descriptor.summaryFields),
    };
    yield* reporter.approval(record);
    yield* notifier.requested(record);
  });

/** The last gate: policy is checked again here, so no tool runs without an allow (or a granted approval). */
export const callTool = (r: {
  agentId: string; tool: string; args: Args; runId: string; tenant: string; idempotencyKey: string;
  approved: boolean; budgetRemainingPct: number;
}): Effect.Effect<Record<string, unknown>, PolicyViolation | ToolFailed | import("./errors").PolicyUnavailable, Registry | Policy> =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const policy = yield* Policy;
    const { impl } = registry.tool(r.agentId, r.tool);
    const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct);
    const allowed = yield* policy.isAllowed(req, r.approved);
    if (!allowed) return yield* Effect.fail(new PolicyViolation({ tool: r.tool }));
    return yield* impl(r.args, { runId: r.runId, tenant: r.tenant, idempotencyKey: r.idempotencyKey });
  });

export const describeTool = (r: { agentId: string; tool: string; args: Args }) =>
  Effect.gen(function* () {
    const { descriptor } = (yield* Registry).tool(r.agentId, r.tool);
    return { sideEffect: descriptor.sideEffect, summary: summaryOf(r.args, descriptor.summaryFields) };
  });

export const report = (u: RunUpdate) => Effect.flatMap(Reporter, (r) => r.run(u));
export const audit = (e: AuditRecord) => Effect.flatMap(Reporter, (r) => r.audit(e));

export type { RunInput };
