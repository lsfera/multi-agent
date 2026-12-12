import { fileURLToPath } from "node:url";
export * from "./types";
export { AgentRegistry, RegistryError, descriptorHash, agentCapabilities } from "./registry";
export { createRuntimeActivities, type RuntimeActivities, type RuntimeDeps, POLICY_VIOLATION } from "./activities";
export { createCedarPolicy, validatePolicies } from "./cedar-policy";
export type { ApprovalDecisionSignal } from "./signals";

/** Absolute path of the generic workflow, for Worker.create({ workflowsPath }). */
export const workflowsPath = fileURLToPath(new URL("./workflow.ts", import.meta.url));
