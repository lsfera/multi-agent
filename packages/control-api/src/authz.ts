import { type AuthRequest, Cedar, type CedarError } from "@agent-platform/cedar"
import { Effect } from "effect"
import type { User } from "./types"

// Same Cedar policy files as the agent tool-call checks, via the shared Cedar service. The human is the principal.

export type ConsoleAction =
  | "approvals/read" |
  "approvals/decide" |
  "runs/read" |
  "runs/kill" |
  "runs/reply"
  | "agents/read" |
  "agents/try" |
  "tests/read" |
  "tests/write" |
  "tests/run" |
  "settings/read" |
  "settings/write"
  | "jobs/read" |
  "jobs/run" |
  "jobs/pause" |
  "jobs/admit" |
  "jobs/waive" |
  "jobs/test"
  | "config/read" |
  "config/write" |
  "config/override"
  | "plugins/read" |
  "plugins/grant" |
  "plugins/try"
  | "integrations/read" |
  "integrations/write"
  | "definitions/read" |
  "definitions/write"

export interface ResourceRef {
  type: "Approval" | "Run" | "Settings" | "Job" | "ConfigScope" | "Plugin" | "Integration" | "Definition"
  id: string
  tenant: string
  requester?: string
  amount?: number
  /** Jobs only: is there a current admission, and the roles it grants. */
  job?: { admitted: boolean; view: readonly string[]; edit: readonly string[]; run: readonly string[] }
  /** Config scopes only: the level, and whether the wider binding (if any) lets this level override it. */
  scope?: { level: string; overrideAllowed: boolean }
}

type CedarValue = NonNullable<AuthRequest["entities"][number]["attrs"][string]>
const ref = (type: string, id: string): CedarValue => ({ __entity: { type, id } })

/** Is this user allowed to do this to this resource? Evaluation problems fail with CedarError (callers deny). */
export const isAllowed = (
  user: User,
  action: ConsoleAction,
  resource: ResourceRef,
  context: Record<string, boolean> = {}
): Effect.Effect<boolean, CedarError, Cedar> => {
  const resourceAttrs: Record<string, CedarValue> = { tenant: ref("Tenant", resource.tenant) }
  if (resource.type === "Approval") {
    resourceAttrs.requester = ref("User", resource.requester ?? "unknown")
    // A Cedar Long: an approval keeps the exact amount, so a fraction is rounded up, as tool calls are.
    resourceAttrs.amount = Math.ceil(resource.amount ?? 0)
  }
  if (resource.type === "Run") {
    resourceAttrs.requester = ref("User", resource.requester ?? "unknown")
  }
  if (resource.type === "Job") {
    const j = resource.job ?? { admitted: false, view: [], edit: [], run: [] }
    resourceAttrs.admitted = j.admitted
    resourceAttrs.view_roles = [...j.view]
    resourceAttrs.edit_roles = [...j.edit]
    resourceAttrs.run_roles = [...j.run]
  }
  if (resource.type === "ConfigScope") {
    resourceAttrs.level = resource.scope?.level ?? "unknown"
    resourceAttrs.override_allowed = resource.scope?.overrideAllowed ?? false
  }
  return Effect.flatMap(Cedar, (cedar) => cedar.isAuthorized({
    principal: { type: "User", id: user.id },
    action: { type: "Action", id: action },
    resource: { type: resource.type, id: resource.id },
    context: action === "approvals/decide" ? { separation_of_duties: context.separation_of_duties ?? true } : {},
    entities: [
      { uid: { type: "Tenant", id: user.tenant }, attrs: {}, parents: [] },
      { uid: { type: "Tenant", id: resource.tenant }, attrs: {}, parents: [] },
      {
        uid: { type: "User", id: user.id },
        attrs: { tenant: ref("Tenant", user.tenant), roles: user.roles },
        parents: [{ type: "Tenant", id: user.tenant }]
      },
      ...(resource.type === "Approval" && resource.requester && resource.requester !== user.id // same entity twice would be an error
        ? [{
          uid: { type: "User", id: resource.requester },
          attrs: { tenant: ref("Tenant", resource.tenant), roles: [] },
          parents: [{ type: "Tenant", id: resource.tenant }]
        }]
        : []),
      {
        uid: { type: resource.type, id: resource.id },
        attrs: resourceAttrs,
        parents: [{ type: "Tenant", id: resource.tenant }]
      }
    ]
  }))
}
