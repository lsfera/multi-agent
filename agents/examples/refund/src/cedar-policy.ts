import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { Ports, PolicyDecision } from "./types";

// Real Cedar evaluation (official cedar-wasm), using the repo's policy/ files.
// "require approval" is not a Cedar outcome, so it is derived from two evaluations:
//   allowed with approval_granted=true but not with false  =>  require_approval.
const require = createRequire(import.meta.url);
const cedar = require("@cedar-policy/cedar-wasm/nodejs") as typeof import("@cedar-policy/cedar-wasm/nodejs");

const policyDir = process.env.POLICY_DIR ?? new URL("../../../../policy/", import.meta.url).pathname;
const schema = readFileSync(`${policyDir}schema.cedarschema`, "utf8");
const policies = readFileSync(`${policyDir}baseline.cedar`, "utf8");

export function validatePolicies(): void {
  const r = cedar.validate({ schema, policies: { staticPolicies: policies } });
  if (r.type === "failure") throw new Error(`cedar validation failed: ${JSON.stringify(r.errors)}`);
  if (r.validationErrors.length > 0) throw new Error(`cedar validation errors: ${JSON.stringify(r.validationErrors)}`);
}

const tools = {
  "orders.read": { side_effect: "read", classification: "internal", descriptor_hash: "sha256:orders-read-v1", capability: "orders.read" },
  "payments.refund": { side_effect: "write", classification: "confidential", descriptor_hash: "sha256:payments-refund-v1", capability: "payments.refund" },
} as const;

export interface CedarOptions {
  riskTier?: string;
  capabilities?: string[];
  budgetRemainingPct?: number;
}

export function createCedarPolicy(opts: CedarOptions = {}): Ports["policy"] {
  const riskTier = opts.riskTier ?? "standard";
  const capabilities = opts.capabilities ?? ["orders.read", "payments.refund"];
  const budget = opts.budgetRemainingPct ?? 100;

  const evaluate = (tool: keyof typeof tools, amount: number, approvalGranted: boolean): boolean => {
    const answer = cedar.isAuthorized({
      principal: { type: "Agent", id: "refund-agent" },
      action: { type: "Action", id: "tools/call" },
      resource: { type: "Tool", id: tool },
      context: { budget_remaining_pct: budget, run_depth: 1, approval_granted: approvalGranted, amount },
      schema,
      validateRequest: true,
      policies: { staticPolicies: policies },
      entities: [
        { uid: { type: "Tenant", id: "t1" }, attrs: {}, parents: [] },
        {
          uid: { type: "Agent", id: "refund-agent" },
          attrs: { risk_tier: riskTier, capabilities },
          parents: [{ type: "Tenant", id: "t1" }],
        },
        { uid: { type: "Tool", id: tool }, attrs: tools[tool], parents: [] },
      ],
    });
    if (answer.type === "failure") throw new Error(`cedar error: ${JSON.stringify(answer.errors)}`); // fail closed upstream
    return answer.response.decision === "allow";
  };

  return {
    decide: async ({ tool, amount }): Promise<PolicyDecision> => {
      if (evaluate(tool, amount, false)) return "allow";
      if (evaluate(tool, amount, true)) return "require_approval";
      return "deny";
    },
  };
}
