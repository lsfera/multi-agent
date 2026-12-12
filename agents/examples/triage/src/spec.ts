import { decodeSpec } from "@agent-platform/arc-llm";
import { Effect } from "effect";
import raw from "./triage.spec.json" with { type: "json" };

/** The spec is data in a JSON file; this decodes it (and fails at startup if it is malformed). */
export const triageSpec = decodeSpec(raw);
export const loadTriageSpec = () => Effect.runPromise(triageSpec); // test and example entrypoints only
