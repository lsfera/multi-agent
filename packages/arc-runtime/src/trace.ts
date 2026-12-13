import { Tracer } from "effect"
import { createHash } from "node:crypto"

const id = (kind: string, runId: string, length: number) =>
  createHash("sha256").update(`${kind}:${runId}`).digest("hex").slice(0, length)

/**
 * The trace of one agent run, derived from its run id. Every process that works on a run (worker, control API) can join
 * the same trace without passing context through Temporal or HTTP, and across retries and restarts.
 */
export const runTrace = (runId: string): Tracer.ExternalSpan =>
  Tracer.externalSpan({ traceId: id("trace", runId, 32), spanId: id("span", runId, 16) })
