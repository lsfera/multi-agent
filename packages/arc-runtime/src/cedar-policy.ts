import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { agentCapabilities } from "./registry";
import type { PolicyDecision, PolicyPort, PolicyRequest } from "./types";

// Real Cedar evaluation (official cedar-wasm) over the repo's policy/ files. Tool attributes come from
// the tool descriptor, so a new use case needs no policy code. "Require approval" is derived from two
// evaluations: allowed with approval_granted=true but not with false.
const require = createRequire(import.meta.url);
const cedar = require("@cedar-policy/cedar-wasm/nodejs") as typeof import("@cedar-policy/cedar-wasm/nodejs");

const policyDir = process.env.POLICY_DIR ?? new URL("../../../policy/", import.meta.url).pathname;
const schema = readFileSync(`${policyDir}schema.cedarschema`, "utf8");
const policies = readFileSync(`${policyDir}baseline.cedar`, "utf8");

export function validatePolicies(): void {
  const r = cedar.validate({ schema, policies: { staticPolicies: policies } });
  if (r.type === "failure") throw new Error(`cedar validation failed: ${JSON.stringify(r.errors)}`);
  if (r.validationErrors.length > 0) throw new Error(`cedar validation errors: ${JSON.stringify(r.validationErrors)}`);
}

function evaluate(req: PolicyRequest, approvalGranted: boolean): boolean {
  const answer = cedar.isAuthorized({
    principal: { type: "Agent", id: req.agent.id },
    action: { type: "Action", id: "tools/call" },
    resource: { type: "Tool", id: req.tool.name },
    context: { budget_remaining_pct: req.budgetRemainingPct, run_depth: 1, approval_granted: approvalGranted, amount: req.amount },
    schema,
    validateRequest: true,
    policies: { staticPolicies: policies },
    entities: [
      { uid: { type: "Tenant", id: "platform" }, attrs: {}, parents: [] },
      {
        uid: { type: "Agent", id: req.agent.id },
        attrs: { risk_tier: req.agent.riskTier, capabilities: agentCapabilities(req.agent) },
        parents: [{ type: "Tenant", id: "platform" }],
      },
      {
        uid: { type: "Tool", id: req.tool.name },
        attrs: {
          side_effect: req.tool.sideEffect, classification: req.tool.classification,
          descriptor_hash: req.descriptorHash, capability: req.tool.capability,
        },
        parents: [],
      },
    ],
  });
  if (answer.type === "failure") throw new Error(`cedar error: ${JSON.stringify(answer.errors)}`); // callers fail closed
  return answer.response.decision === "allow";
}

export function createCedarPolicy(): PolicyPort {
  return {
    decide: async (req): Promise<PolicyDecision> => {
      if (evaluate(req, false)) return "allow";
      if (evaluate(req, true)) return "require_approval";
      return "deny";
    },
    isAllowed: async (req, approvalGranted) => evaluate(req, approvalGranted),
  };
}
