import { decodeSpec } from "@agent-platform/arc-llm"
import raw from "./staff.spec.json" with { type: "json" }

/** The spec is data in a JSON file; this decodes it (and fails at startup if it is malformed). */
export const staffSpec = decodeSpec(raw)
