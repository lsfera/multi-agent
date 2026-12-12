// Real Cedar evaluation over the repo's policy/ files. No Temporal needed.
import { describe, it, expect } from "vitest";
import { createCedarPolicy, validatePolicies } from "../src/cedar-policy";

describe("cedar policy", () => {
  it("validates against the schema", () => validatePolicies());

  it("allows the read tool", async () => {
    expect(await createCedarPolicy().decide({ tool: "orders.read", amount: 0 })).toBe("allow");
  });

  it("requires approval for a normal refund", async () => {
    expect(await createCedarPolicy().decide({ tool: "payments.refund", amount: 120 })).toBe("require_approval");
  });

  it("denies a refund above the hard cap", async () => {
    expect(await createCedarPolicy().decide({ tool: "payments.refund", amount: 5000 })).toBe("deny");
  });

  it("denies when the agent lacks the capability", async () => {
    const p = createCedarPolicy({ capabilities: ["orders.read"] });
    expect(await p.decide({ tool: "payments.refund", amount: 120 })).toBe("deny");
    expect(await p.decide({ tool: "orders.read", amount: 0 })).toBe("allow");
  });

  it("denies a write when the budget is exhausted", async () => {
    const p = createCedarPolicy({ budgetRemainingPct: 0 });
    expect(await p.decide({ tool: "payments.refund", amount: 120 })).toBe("deny");
  });
});
