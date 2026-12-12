import { Effect, Schema } from "effect";
import { BrainFailed, InvalidArgs, InvalidRun, PolicyUnavailable, PolicyViolation, RegistryError, ToolFailed } from "./errors.ts";
import { Brain, Notifier, Policy, Registry, Reporter } from "./services.ts";
import { RunInputSchema, ProposalSchema } from "./schemas.ts";
import { descriptorHash } from "./registry.ts";
import type {
  AgentDeclaration, ApprovalRecord, Args, AuditRecord, PolicyDecision, PolicyRequest, Proposal, RunInput, RunUpdate, StepRecord,
} from "./types.ts";

// Pure Effect programs: no I/O of their own, no runtime. Entrypoints (activities, tests) run them.

// A declared amount field must hold a finite, non-negative number. Anything else fails the call instead of
// defaulting to 0, because a 0 would slip under the policy cap.
const amountOf = (tool: string, args: Args, field?: string): Effect.Effect<number, InvalidArgs> => {
  if (!field) return Effect.succeed(0);
  const v = args[field];
  return typeof v === "number" && Number.isFinite(v) && v >= 0
    ? Effect.succeed(Math.round(v))
    : Effect.fail(new InvalidArgs({ tool, reason: `${field} must be a finite non-negative number` }));
};

// Registry lookups throw; surface them as typed failures instead of defects.
const lookup = <A>(f: () => A) => Effect.try({ try: f, catch: (e) => e instanceof RegistryError ? e : new RegistryError({ reason: String(e) }) });
const summaryOf = (args: Args, fields: readonly string[] = []): Record<string, string | number> => {
  const out: Record<string, string | number> = {};
  for (const f of fields) { const v = args[f]; if (typeof v === "string" || typeof v === "number") out[f] = v; }
  return out;
};

const policyRequest = (agentId: string, tool: string, args: Args, budgetRemainingPct: number) =>
  Effect.gen(function* () {
    const registry = yield* Registry;
    const { descriptor } = yield* lookup(() => registry.tool(agentId, tool));
    const agent = yield* lookup(() => registry.agent(agentId));
    const amount = yield* amountOf(tool, args, descriptor.amountField);
    return { agent, tool: descriptor, descriptorHash: descriptorHash(descriptor), amount, budgetRemainingPct } satisfies PolicyRequest;
  });

/** Validates the run input and returns the agent declaration the workflow will follow. */
export const startRun = Effect.fn("arc.startRun")(
  function* (raw: unknown): Effect.fn.Return<AgentDeclaration, InvalidRun, Registry> {
    const input = yield* Schema.decodeUnknownEffect(RunInputSchema)(raw).pipe(
      Effect.mapError((e) => new InvalidRun({ reason: `invalid run input: ${e.message}` })),
    );
    const registry = yield* Registry;
    return yield* Effect.try({ try: () => registry.agent(input.agentId), catch: () => new InvalidRun({ reason: `unknown agent ${input.agentId}` }) });
  });

/** Asks the brain and validates what it proposed: a brain cannot hand the runtime a malformed step. */
export const nextStep = Effect.fn("arc.nextStep")(
  function* (ctx: { agentId: string; input: Args; step: number; history: StepRecord[] }): Effect.fn.Return<Proposal, BrainFailed, Brain> {
    yield* Effect.annotateCurrentSpan({ agentId: ctx.agentId, step: ctx.step });
    const brain = yield* Brain;
    const raw = yield* brain.next(ctx);
    return yield* Schema.decodeUnknownEffect(ProposalSchema)(raw).pipe(
      Effect.map((p) => p as Proposal),
      Effect.mapError((e) => new BrainFailed({ cause: `invalid proposal: ${e.message}` })),
    );
  });

export const checkPolicy = Effect.fn("arc.checkPolicy")(
  function* (r: { agentId: string; tool: string; args: Args; budgetRemainingPct: number }) {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, tool: r.tool });
    const policy = yield* Policy;
    const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct);
    return yield* policy.decide(req) satisfies Effect.Effect<PolicyDecision, unknown>;
  });

export const requestApproval = Effect.fn("arc.requestApproval")(
  function* (r: {
    approvalId: string; runId: string; tenant: string; requester: string; agentId: string; tool: string; args: Args;
  }) {
    yield* Effect.annotateCurrentSpan({ runId: r.runId, tenant: r.tenant, agentId: r.agentId, tool: r.tool, approvalId: r.approvalId });
    const registry = yield* Registry;
    const reporter = yield* Reporter;
    const notifier = yield* Notifier;
    const { descriptor } = yield* lookup(() => registry.tool(r.agentId, r.tool));
    const amount = yield* amountOf(r.tool, r.args, descriptor.amountField);
    const record: ApprovalRecord = {
      id: r.approvalId, runId: r.runId, tenant: r.tenant, requester: r.requester, agentId: r.agentId,
      tool: r.tool, toolDescription: descriptor.description,
      amount, summary: summaryOf(r.args, descriptor.summaryFields),
    };
    yield* reporter.approval(record);
    yield* notifier.requested(record);
  });

/** The last gate: policy is checked again here, so no tool runs without an allow (or a granted approval). */
export const callTool = Effect.fn("arc.callTool")(
  function* (r: {
    agentId: string; tool: string; args: Args; runId: string; tenant: string; idempotencyKey: string;
    approved: boolean; budgetRemainingPct: number;
  }): Effect.fn.Return<Record<string, unknown>, PolicyViolation | ToolFailed | InvalidArgs | RegistryError | PolicyUnavailable, Registry | Policy> {
    // Ids only, never argument values: audit and traces must not carry payload content.
    yield* Effect.annotateCurrentSpan({ runId: r.runId, tenant: r.tenant, agentId: r.agentId, tool: r.tool, approved: r.approved, idempotencyKey: r.idempotencyKey });
    const registry = yield* Registry;
    const policy = yield* Policy;
    const { impl } = yield* lookup(() => registry.tool(r.agentId, r.tool));
    const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct);
    const allowed = yield* policy.isAllowed(req, r.approved);
    if (!allowed) {
      yield* Effect.logWarning("tool call denied at the last gate");
      return yield* Effect.fail(new PolicyViolation({ tool: r.tool }));
    }
    return yield* impl(r.args, { runId: r.runId, tenant: r.tenant, idempotencyKey: r.idempotencyKey });
  });

export const describeTool = Effect.fn("arc.describeTool")(
  function* (r: { agentId: string; tool: string; args: Args }) {
    const registry = yield* Registry;
    const { descriptor } = yield* lookup(() => registry.tool(r.agentId, r.tool));
    return { sideEffect: descriptor.sideEffect, summary: summaryOf(r.args, descriptor.summaryFields) };
  });

export const report = Effect.fn("arc.report")((u: RunUpdate) => Effect.flatMap(Reporter, (r) => r.run(u)));
export const audit = Effect.fn("arc.audit")((e: AuditRecord) => Effect.flatMap(Reporter, (r) => r.audit(e)));

export type { RunInput };
