import { Reporter, ReportFailed } from "@agent-platform/arc-runtime"
import {
  type AgentRegistration,
  type ApprovalRecord,
  ApprovalSchema,
  type AuditRecord,
  type RunEvent,
  RunSchema,
  type RunUpdate,
  type TenantId,
  TenantIdSchema
} from "@agent-platform/contracts"
import { toApproval, toRun } from "@agent-platform/control-client"
import { Effect, Layer, Schema } from "effect"
import { nowIso } from "./clock"
import { BadRequest, Unavailable } from "./errors"
import type { Store } from "./store"
import type { Agent, AuditEntry } from "./types"

// Adapters for the runtime's Reporter port. The report shapes come from the shared contracts.

/** In-process: the runtime writes straight to the store (tests, single-process dev). A store failure is a `ReportFailed`. */
export const storeReporterLayer = (store: Store): Layer.Layer<Reporter> => {
  const failed = <A>(effect: Effect.Effect<A, Unavailable>) =>
    Effect.mapError(effect, (e) => new ReportFailed({ cause: e.cause }))
  // The runtime reports plain strings. Here they are checked and branded, and a report that is not valid fails.
  const checked = <S extends Schema.Decoder<unknown>>(schema: S, wire: unknown) =>
    Schema.decodeUnknownEffect(schema)(wire).pipe(Effect.mapError((cause) => new ReportFailed({ cause })))
  return Layer.succeed(Reporter, {
    run: (u) => Effect.flatMap(checked(RunSchema, toRun(u)), (run) => failed(store.upsertRun(run))),
    audit: (e) => failed(Effect.flatMap(nowIso, (ts) => store.appendAudit({ ...e, ts }))),
    event: (e) => failed(store.appendRunEvent(e)),
    // activity retries must not reopen a decided approval
    approval: (a) =>
      Effect.flatMap(
        checked(ApprovalSchema, toApproval(a)),
        (approval) => failed(Effect.asVoid(store.insertApprovalIfAbsent(approval)))
      )
  })
}

/** The registration shape (and the runtime's readonly declaration) as a stored agent, in plain copies. */
export function toAgent({ tenant, spec: _, ...d }: Omit<AgentRegistration, "tenant"> & { tenant: TenantId }): Agent {
  const tools = d.tools.map((t): Agent["tools"][number] => ({
    ...t,
    summaryFields: t.summaryFields && [...t.summaryFields]
  }))
  return {
    ...d,
    tenant,
    tools,
    limits: { maxSteps: d.limits.maxSteps, approvalTimeoutMs: d.limits.approvalTimeoutMs },
    capabilities: d.capabilities ? [...d.capabilities] : [...new Set(d.tools.map((t) => t.capability))]
  }
}

/** Makes an agent declaration visible in the console for a tenant (in-process: tests, single-process dev). */
export function registerAgent(store: Store, tenant: string, declaration: Omit<AgentRegistration, "tenant">) {
  return Schema.decodeUnknownEffect(TenantIdSchema)(tenant).pipe(
    // A bad tenant is the caller's mistake, not the store being down.
    Effect.mapError(() => new BadRequest({ reason: "invalid tenant" })),
    Effect.flatMap((id) => store.upsertAgent(toAgent({ ...declaration, tenant: id })))
  )
}
