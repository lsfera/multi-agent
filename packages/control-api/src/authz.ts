import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import type { User } from "./types";

// Same Cedar policy files as the agent tool-call checks. The human is the principal.
const require = createRequire(import.meta.url);
const cedar = require("@cedar-policy/cedar-wasm/nodejs") as typeof import("@cedar-policy/cedar-wasm/nodejs");
const policyDir = process.env.POLICY_DIR ?? new URL("../../../policy/", import.meta.url).pathname;
const schema = readFileSync(`${policyDir}schema.cedarschema`, "utf8");
const policies = readFileSync(`${policyDir}baseline.cedar`, "utf8");

export type ConsoleAction =
  | "approvals/read" | "approvals/decide" | "runs/read" | "runs/kill"
  | "agents/read" | "settings/read" | "settings/write";

export interface ResourceRef {
  type: "Approval" | "Run" | "Settings";
  id: string;
  tenant: string;
  requester?: string;
  amount?: number;
}

type CedarValue = import("@cedar-policy/cedar-wasm/nodejs").CedarValueJson;
const ref = (type: string, id: string): CedarValue => ({ __entity: { type, id } });

export function isAllowed(
  user: User, action: ConsoleAction, resource: ResourceRef, context: Record<string, boolean> = {},
): boolean {
  const resourceAttrs: Record<string, CedarValue> = { tenant: ref("Tenant", resource.tenant) };
  if (resource.type === "Approval") {
    resourceAttrs.requester = ref("User", resource.requester ?? "unknown");
    resourceAttrs.amount = resource.amount ?? 0;
  }
  const answer = cedar.isAuthorized({
    principal: { type: "User", id: user.id },
    action: { type: "Action", id: action },
    resource: { type: resource.type, id: resource.id },
    context: action === "approvals/decide" ? { separation_of_duties: context.separation_of_duties ?? true } : {},
    schema,
    validateRequest: true,
    policies: { staticPolicies: policies },
    entities: [
      { uid: { type: "Tenant", id: user.tenant }, attrs: {}, parents: [] },
      { uid: { type: "Tenant", id: resource.tenant }, attrs: {}, parents: [] },
      { uid: { type: "User", id: user.id }, attrs: { tenant: ref("Tenant", user.tenant), roles: user.roles }, parents: [{ type: "Tenant", id: user.tenant }] },
      ...(resource.type === "Approval" && resource.requester && resource.requester !== user.id // same entity twice would be an error
        ? [{ uid: { type: "User", id: resource.requester }, attrs: { tenant: ref("Tenant", resource.tenant), roles: [] }, parents: [{ type: "Tenant", id: resource.tenant }] }]
        : []),
      { uid: { type: resource.type, id: resource.id }, attrs: resourceAttrs, parents: [{ type: "Tenant", id: resource.tenant }] },
    ],
  });
  if (answer.type === "failure") throw new Error(`cedar error: ${JSON.stringify(answer.errors)}`); // fail closed: caller returns 500/deny
  return answer.response.decision === "allow";
}
