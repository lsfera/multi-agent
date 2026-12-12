import { fileURLToPath } from "node:url";

/** Absolute path of the generic workflow, for Worker.create({ workflowsPath }). */
export const workflowsPath = fileURLToPath(new URL("./workflow.ts", import.meta.url));
