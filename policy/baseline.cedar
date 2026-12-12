// DRAFT, untested. Deny by default (Cedar's default). Capabilities come from the registry entry.

// An agent may call a non-writing tool (side_effect none or read) if its registry entry grants the tool's capability.
permit (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when {
  (resource.side_effect == "none" || resource.side_effect == "read") &&
  principal.capabilities.contains(resource.capability)
};

// Side-effecting tools additionally need a granted approval and remaining budget.
permit (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when {
  resource.side_effect == "write" &&
  principal.capabilities.contains(resource.capability) &&
  context.approval_granted &&
  context.budget_remaining_pct > 0
};

// Restricted data never flows to low-trust agents, whatever else permits it.
forbid (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when {
  resource.classification == "restricted" && principal.risk_tier == "low_trust"
};

// Runaway delegation.
forbid (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when { context.run_depth > 5 };

// Hard cap, independent of approvals: no single call above 1000.
forbid (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when { context.amount > 1000 };
