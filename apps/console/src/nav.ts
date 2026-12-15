import type { Role, User } from "@agent-platform/control-api/types"

export type ViewId =
  | "home"
  | "approver"
  | "operator"
  | "jobs"
  | "chat"
  | "agents"
  | "catalog"
  | "integrations"
  | "keys"
  | "admin"

/** Pages are grouped in the menu: the work that comes in, building agents and jobs, and governing the tenant. */
export type NavGroup = "work" | "build" | "govern"

export const views: ReadonlyArray<{ id: ViewId; label: string; group: NavGroup; roles: ReadonlyArray<Role> }> = [
  { id: "home", label: "Start", group: "work", roles: ["tenant_admin", "manager"] },
  { id: "approver", label: "Approvals", group: "work", roles: ["approver"] },
  { id: "operator", label: "Runs", group: "work", roles: ["operator", "approver", "tenant_admin"] },
  { id: "chat", label: "Chat", group: "work", roles: ["operator", "tenant_admin", "manager", "approver"] },
  { id: "integrations", label: "APIs", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "catalog", label: "Catalog", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "agents", label: "Agents", group: "build", roles: ["tenant_admin", "operator", "manager"] },
  { id: "jobs", label: "Jobs", group: "build", roles: ["operator", "tenant_admin", "manager", "approver"] },
  { id: "keys", label: "Keys", group: "govern", roles: ["tenant_admin", "manager"] },
  { id: "admin", label: "Tenant settings", group: "govern", roles: ["tenant_admin"] }
]

/** Which views a user sees. The API still authorizes every call with Cedar; this only shapes the menu. */
export function visibleViews(user: User) {
  return views.filter((v) => v.roles.some((r) => user.roles.includes(r)))
}
