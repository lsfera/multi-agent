import type { Role, User } from "@agent-platform/control-api/types"

export type ViewId =
  | "approver"
  | "operator"
  | "jobs"
  | "chat"
  | "agents"
  | "catalog"
  | "integrations"
  | "keys"
  | "admin"

export const views: Array<{ id: ViewId; label: string; roles: Role[] }> = [
  { id: "approver", label: "Approvals", roles: ["approver"] },
  { id: "operator", label: "Runs", roles: ["operator", "approver", "tenant_admin"] },
  { id: "jobs", label: "Jobs", roles: ["operator", "tenant_admin", "manager", "approver"] },
  { id: "chat", label: "Chat", roles: ["operator", "tenant_admin", "manager", "approver"] },
  { id: "agents", label: "Agents", roles: ["tenant_admin", "operator", "manager"] },
  { id: "catalog", label: "Catalog", roles: ["tenant_admin", "operator", "manager"] },
  { id: "integrations", label: "APIs", roles: ["tenant_admin", "operator", "manager"] },
  { id: "keys", label: "Keys", roles: ["tenant_admin", "manager"] },
  { id: "admin", label: "Tenant settings", roles: ["tenant_admin"] }
]

/** Which views a user sees. The API still authorizes every call with Cedar; this only shapes the menu. */
export function visibleViews(user: User) {
  return views.filter((v) => v.roles.some((r) => user.roles.includes(r)))
}
