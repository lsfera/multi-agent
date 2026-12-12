import { describe, it, expect } from "vitest";
import { Effect, Layer } from "effect";
import {
  AgentRegistry, Brain, Notifier, Policy, PolicyUnavailable, Reporter, core, runtimeLayer,
  type ApprovalRecord, type AuditRecord, type PolicyDecision, type RunUpdate, type ToolDescriptor,
} from "../src/index.ts";

// Core programs against in-memory test layers: no Temporal, no Cedar, no timers.
const read: ToolDescriptor = { name: "t.get", description: "Read", sideEffect: "read", classification: "internal", capability: "t.read", summaryFields: ["id"] };
const write: ToolDescriptor = { name: "t.put", description: "Write", sideEffect: "write", classification: "internal", capability: "t.write", idempotent: true, summaryFields: ["id", "amount"], amountField: "amount" };
const agent = { id: "a", name: "A", description: "", riskTier: "standard", tools: [read, write], limits: { maxSteps: 3, approvalTimeoutMs: 1000 } };

function harness(opts: { decision?: PolicyDecision; allowed?: boolean; policyDown?: boolean; proposal?: unknown } = {}) {
  const calls: string[] = [];
  const approvals: ApprovalRecord[] = [];
  const notified: ApprovalRecord[] = [];
  const registry = new AgentRegistry().register(agent, {
    "t.get": () => Effect.sync(() => { calls.push("t.get"); return {}; }),
    "t.put": () => Effect.sync(() => { calls.push("t.put"); return { ok: true }; }),
  });
  const down = Effect.fail(new PolicyUnavailable({ cause: "down" }));
  const layer = runtimeLayer({
    registry,
    policy: Layer.succeed(Policy, {
      decide: () => opts.policyDown ? down : Effect.succeed(opts.decision ?? "allow"),
      isAllowed: () => opts.policyDown ? down : Effect.succeed(opts.allowed ?? true),
    }),
    brain: Layer.succeed(Brain, { next: () => Effect.succeed(opts.proposal ?? { type: "finish", output: {} }) }),
    reporter: Layer.succeed(Reporter, {
      run: (_u: RunUpdate) => Effect.void, audit: (_e: AuditRecord) => Effect.void,
      approval: (a: ApprovalRecord) => Effect.sync(() => { approvals.push(a); }),
    }),
    notifier: Layer.succeed(Notifier, { requested: (a) => Effect.sync(() => { notified.push(a); }) }),
  });
  return { layer, calls, approvals, notified };
}

describe("core programs with test layers", () => {
  it("callTool runs the tool when the last gate allows it", async () => {
    const h = harness();
    const out = await Effect.runPromise(core.callTool({ agentId: "a", tool: "t.get", args: { id: "1" }, runId: "r", tenant: "t", idempotencyKey: "k", approved: false, budgetRemainingPct: 100 }).pipe(Effect.provide(h.layer)));
    expect(out).toEqual({});
    expect(h.calls).toEqual(["t.get"]);
  });

  it("callTool fails with PolicyViolation and never runs the tool when the gate denies", async () => {
    const h = harness({ allowed: false });
    const e = await Effect.runPromise(Effect.flip(core.callTool({ agentId: "a", tool: "t.put", args: { id: "1", amount: 5 }, runId: "r", tenant: "t", idempotencyKey: "k", approved: false, budgetRemainingPct: 100 }).pipe(Effect.provide(h.layer))));
    expect(e._tag).toBe("PolicyViolation");
    expect(h.calls).toEqual([]);
  });

  it("an unknown tool is a typed RegistryError, not a defect", async () => {
    const h = harness();
    const e = await Effect.runPromise(Effect.flip(core.callTool({ agentId: "a", tool: "nope", args: {}, runId: "r", tenant: "t", idempotencyKey: "k", approved: true, budgetRemainingPct: 100 }).pipe(Effect.provide(h.layer))));
    expect(e._tag).toBe("RegistryError");
  });

  it("policy unavailable surfaces as PolicyUnavailable (callers deny)", async () => {
    const h = harness({ policyDown: true });
    const e = await Effect.runPromise(Effect.flip(core.checkPolicy({ agentId: "a", tool: "t.get", args: {}, budgetRemainingPct: 100 }).pipe(Effect.provide(h.layer))));
    expect(e._tag).toBe("PolicyUnavailable");
  });

  it("nextStep rejects a malformed proposal as BrainFailed", async () => {
    const h = harness({ proposal: { type: "tool", args: {} } });
    const e = await Effect.runPromise(Effect.flip(core.nextStep({ agentId: "a", input: {}, step: 0, history: [] }).pipe(Effect.provide(h.layer))));
    expect(e._tag).toBe("BrainFailed");
  });

  it("requestApproval reports the approval with the amount and notifies once", async () => {
    const h = harness();
    await Effect.runPromise(core.requestApproval({ approvalId: "ap1", runId: "r", tenant: "t", requester: "u", agentId: "a", tool: "t.put", args: { id: "1", amount: 42 } }).pipe(Effect.provide(h.layer)));
    expect(h.approvals).toHaveLength(1);
    expect(h.approvals[0]).toMatchObject({ id: "ap1", amount: 42, summary: { id: "1", amount: 42 } });
    expect(h.notified).toHaveLength(1);
  });
});
