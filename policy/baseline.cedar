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

// ---- Console: role-based access, always within the user's own tenant ----
permit (principal is User, action == Action::"approvals/read", resource is Approval)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("approver") || principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"approvals/decide", resource is Approval)
when { principal.tenant == resource.tenant && principal.roles.contains("approver") };

permit (principal is User, action == Action::"runs/read", resource is Run)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("approver") || principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"runs/kill", resource is Run)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"agents/read", resource is Settings)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"settings/read", resource is Settings)
when { principal.tenant == resource.tenant };

permit (principal is User, action == Action::"settings/write", resource is Settings)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// Jobs: reading and running (manual trigger) and pausing a schedule are operator work. A run started this way still
// needs the same human approvals for writes; nothing here approves anything.
permit (principal is User, action == Action::"jobs/read", resource is Job)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"jobs/run", resource is Job)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"jobs/pause", resource is Job)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

// Separation of duties: a configurable tenant policy, not hardcoded. When on, nobody approves their own request.
forbid (principal is User, action == Action::"approvals/decide", resource is Approval)
when { context.separation_of_duties && principal == resource.requester };
