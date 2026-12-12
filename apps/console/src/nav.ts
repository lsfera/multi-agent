import type { Role, User } from "@agent-platform/control-api/types";

export type ViewId = "approver" | "operator" | "admin";

export const views: Array<{ id: ViewId; label: string; role: Role }> = [
  { id: "approver", label: "Approvals", role: "approver" },
  { id: "operator", label: "Runs", role: "operator" },
  { id: "admin", label: "Tenant settings", role: "tenant_admin" },
];

/** Which views a user sees. The API still authorizes every call with Cedar; this only shapes the menu. */
export function visibleViews(user: User) {
  return views.filter((v) => user.roles.includes(v.role));
}
