import { type AuthRequest, Cedar, CedarLive } from "@agent-platform/cedar"
import { Effect, Layer } from "effect"
import { PolicyUnavailable } from "./errors"
import { agentCapabilities } from "./registry"
import { Policy } from "./services"
import type { PolicyDecision, PolicyRequest } from "./types"

// Agent tool-call policy on top of the shared Cedar service. Tool attributes come from the tool descriptor,
// so a new use case needs no policy code. "Require approval" is derived from two evaluations:
// allowed with approval_granted=true but not with false.
const authRequest = (req: PolicyRequest, approvalGranted: boolean): AuthRequest => ({
  principal: { type: "Agent", id: req.agent.id },
  action: { type: "Action", id: "tools/call" },
  resource: { type: "Tool", id: req.tool.name },
  context: {
    budget_remaining_pct: req.budgetRemainingPct,
    run_depth: req.depth ?? 1,
    approval_granted: approvalGranted,
    amount: req.amount,
    amount_capped: req.amountCap.capped,
    amount_cap: req.amountCap.cap
  },
  entities: [
    { uid: { type: "Tenant", id: "platform" }, attrs: {}, parents: [] },
    {
      uid: { type: "Agent", id: req.agent.id },
      attrs: { risk_tier: req.agent.riskTier, capabilities: [...agentCapabilities(req.agent)] },
      parents: [{ type: "Tenant", id: "platform" }]
    },
    {
      uid: { type: "Tool", id: req.tool.name },
      attrs: {
        side_effect: req.tool.sideEffect,
        classification: req.tool.classification,
        descriptor_hash: req.descriptorHash,
        capability: req.tool.capability
      },
      parents: []
    }
  ]
})

/**
 * Policy backed by the Cedar service. Evaluation errors become PolicyUnavailable, which callers treat as deny.
 * Building this layer reads POLICY_DIR and validates the policies, so a bad policy fails at startup.
 */
export const PolicyFromCedar = Layer.effect(
  Policy,
  Effect.gen(function*() {
    const cedar = yield* Cedar
    const allowed = (req: PolicyRequest, granted: boolean) =>
      cedar.isAuthorized(authRequest(req, granted)).pipe(Effect.mapError((cause) => new PolicyUnavailable({ cause })))
    return Policy.of({
      decide: (req) => Effect.gen(function*() {
        if (yield* allowed(req, false)) return "allow" as PolicyDecision
        return (yield* allowed(req, true)) ? "require_approval" as PolicyDecision : "deny" as PolicyDecision
      }),
      isAllowed: allowed
    })
  })
)

/** Real Cedar, configured from the environment. */
export const CedarPolicyLive = PolicyFromCedar.pipe(Layer.provide(CedarLive))
