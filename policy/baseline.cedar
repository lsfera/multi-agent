// Deny by default (Cedar's default). Capabilities come from the registry entry.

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

// Hard cap, independent of approvals: no single call above the tenant's limit (a tenant setting, 1000 unless changed).
// On unless the tenant's admin turns it off; then approvals are the only limit on amounts.
forbid (
  principal is Agent,
  action == Action::"tools/call",
  resource is Tool
) when { context.amount_capped && context.amount > context.amount_cap };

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

// Whoever started a run reads it back, answers what it asks in a conversation, and ends that conversation. Only they:
// no role lets one person speak in another's.
permit (principal is User, action in [Action::"runs/read", Action::"runs/reply"], resource is Run)
when { principal.tenant == resource.tenant && resource.requester == principal };

// The dashboard has numbers and the names of jobs and agents, nothing of a run: so managers see it too, who answer for
// the jobs it counts.
permit (principal is User, action == Action::"dashboard/read", resource is Settings)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("approver") || principal.roles.contains("operator") ||
        principal.roles.contains("manager") || principal.roles.contains("tenant_admin")) };

// The installation's dashboard: numbers for each tenant, for those who run the platform. The only rule that reaches over
// tenants. It allows this one read, and being one of them counts nowhere else.
permit (principal is User, action == Action::"installation/read", resource is Installation)
when { principal.installation };

permit (principal is User, action == Action::"agents/read", resource is Settings)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("operator") || principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"settings/read", resource is Settings)
when { principal.tenant == resource.tenant };

permit (principal is User, action == Action::"settings/write", resource is Settings)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// ---- Jobs (catalog) ----
// A job enters the catalog when a manager admits it, with role assignments (view, edit, run). Runs are authorized by
// those grants, not approved one by one. Writes inside a run still need a human approval wherever the policy says so:
// nothing here approves anything. Managers and tenant admins can always see jobs, so there is someone to admit them.
permit (principal is User, action == Action::"jobs/read", resource is Job)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("manager") || principal.roles.contains("tenant_admin") ||
        (resource.admitted && principal.roles.containsAny(resource.view_roles))) };

permit (principal is User, action == Action::"jobs/run", resource is Job)
when { principal.tenant == resource.tenant && resource.admitted && principal.roles.containsAny(resource.run_roles) };

// Pausing or resuming a schedule is editing how the job runs.
permit (principal is User, action == Action::"jobs/pause", resource is Job)
when { principal.tenant == resource.tenant && resource.admitted && principal.roles.containsAny(resource.edit_roles) };

// Waiving human approval for scheduled runs is a separate, narrower power than admitting: managers only, per tool, and
// it never lifts hard caps (the amount, classification and budget rules above still apply at every call).
permit (principal is User, action == Action::"jobs/waive", resource is Job)
when { principal.tenant == resource.tenant && principal.roles.contains("manager") };

permit (principal is User, action == Action::"jobs/admit", resource is Job)
when { principal.tenant == resource.tenant && principal.roles.contains("manager") };

// ---- Calls from other agents (A2A) ----
// A job a manager admitted, by a client the job names, of the same tenant. A chain of agents calling agents ends at
// three: two that call each other stop there. Writes in the run are checked and approved as in any other.
permit (principal is ServiceClient, action == Action::"a2a/call", resource is Job)
when { principal.tenant == resource.tenant && resource.admitted &&
       resource.a2a_clients.contains(principal.client_id) };

forbid (principal is ServiceClient, action == Action::"a2a/call", resource is Job)
when { context.hops > 3 };

// Following a task it started needs no admission, so it can still be read or cancelled after the job changed.
permit (principal is ServiceClient, action == Action::"a2a/follow", resource is Job)
when { principal.tenant == resource.tenant && resource.a2a_clients.contains(principal.client_id) };

// ---- Keys and settings by scope ----
// The tenant level belongs to the tenant admin, team and job levels to managers. Replacing something a wider level set
// also needs config/override, which the wider binding can withhold from everyone below it.
permit (principal is User, action == Action::"config/read", resource is ConfigScope)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("manager")) };

permit (principal is User, action == Action::"config/write", resource is ConfigScope)
when { principal.tenant == resource.tenant &&
       ((resource.level == "tenant" && principal.roles.contains("tenant_admin")) ||
        ((resource.level == "team" || resource.level == "job") && principal.roles.contains("manager"))) };

permit (principal is User, action == Action::"config/override", resource is ConfigScope)
when { principal.tenant == resource.tenant && resource.override_allowed &&
       ((resource.level == "tenant" && principal.roles.contains("tenant_admin")) ||
        ((resource.level == "team" || resource.level == "job") && principal.roles.contains("manager"))) };

// ---- Catalog servers ----
// Installing third-party software is the tenant admin's decision; operators and managers can see what runs.
permit (principal is User, action == Action::"plugins/read", resource is Plugin)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("operator") ||
        principal.roles.contains("manager")) };

permit (principal is User, action in [Action::"plugins/grant", Action::"plugins/try"], resource is Plugin)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// ---- API integrations ----
// Deciding which operations of an outside API become tools, and which key they use, is the tenant admin's decision.
permit (principal is User, action == Action::"integrations/read", resource is Integration)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("operator") ||
        principal.roles.contains("manager")) };

permit (principal is User, action in [Action::"integrations/write", Action::"integrations/try"], resource is Integration)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// ---- Agents elsewhere ----
// Where a tenant's agents may send a task, and with which key, is the tenant admin's decision.
permit (principal is User, action == Action::"peers/read", resource is Peer)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("operator") ||
        principal.roles.contains("manager")) };

permit (principal is User, action == Action::"peers/write", resource is Peer)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// ---- Agents and jobs made in the console ----
// The tenant admin writes them; admitting a job stays with managers (jobs/admit above).
permit (principal is User, action == Action::"definitions/read", resource is Definition)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("operator") ||
        principal.roles.contains("manager")) };

permit (principal is User, action == Action::"definitions/write", resource is Definition)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

// A trial reads and asks like any run, and stops at its first write: nothing is written and nobody is asked to approve.
// The tenant admin tries what they write; a manager may test a release before admitting it.
permit (principal is User, action == Action::"agents/try", resource is Definition)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

permit (principal is User, action == Action::"jobs/test", resource is Job)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("manager")) };

// An agent's tests are copied from runs and hold their content, so they are read as runs are. The tenant admin keeps and
// removes them; a manager may run them before admitting, and sees how they went, not what they hold.
permit (principal is User, action == Action::"tests/read", resource is Definition)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("approver") || principal.roles.contains("operator") ||
        principal.roles.contains("tenant_admin")) };

permit (principal is User, action == Action::"tests/write", resource is Definition)
when { principal.tenant == resource.tenant && principal.roles.contains("tenant_admin") };

permit (principal is User, action == Action::"tests/run", resource is Definition)
when { principal.tenant == resource.tenant &&
       (principal.roles.contains("tenant_admin") || principal.roles.contains("manager")) };

// Separation of duties: a configurable tenant policy, not hardcoded. When on, nobody approves their own request.
forbid (principal is User, action == Action::"approvals/decide", resource is Approval)
when { context.separation_of_duties && principal == resource.requester };
