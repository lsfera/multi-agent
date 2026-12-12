import { fileURLToPath } from "node:url";
export * from "./types";
export { AgentRegistry, descriptorHash, agentCapabilities } from "./registry";
export * from "./errors";
export * from "./services";
export * from "./schemas";
export * as core from "./core";
export { runtimeLayer, toolFromPromise, reporterLayerFromPromises } from "./layers";
export { createRuntimeActivities, type RuntimeActivities, POLICY_VIOLATION } from "./activities";
export { CedarPolicyLive, validatePolicies } from "./cedar-policy";
export type { ApprovalDecisionSignal } from "./signals";

/** Absolute path of the generic workflow, for Worker.create({ workflowsPath }). */
export const workflowsPath = fileURLToPath(new URL("./workflow.ts", import.meta.url));
