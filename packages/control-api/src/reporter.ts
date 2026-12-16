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
import { Effect, Layer, Schema } from "effect"
import { nowIso } from "./clock"
import { BadRequest, Unavailable } from "./errors"
import type { Store } from "./store"
import type { Agent, AuditEntry } from "./types"

// Adapters for the runtime's Reporter port. The report shapes come from the shared contracts.

const toRun = (u: RunUpdate): typeof RunSchema.Encoded => ({
  id: u.runId,
  tenant: u.tenant,
  agentId: u.agentId,
  status: u.status,
  outcome: u.outcome,
  startedAt: u.startedAt,
  requester: u.requester,
  summary: u.summary,
  ...(u.trial ? { trial: true } : {}),
  ...(u.parent ? { parent: u.parent } : {})
})
const toApproval = (a: ApprovalRecord): typeof ApprovalSchema.Encoded => ({
  id: a.id,
  runId: a.runId,
  tenant: a.tenant,
  requester: a.requester,
  amount: a.amount,
  status: "pending",
  tool: a.tool,
  toolDescription: a.toolDescription,
  summary: a.summary
})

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

/**
 * Over HTTP to the control API's internal ingest endpoints (the deployed shape). Each call gives up after `timeoutMs`,
 * so a control API that hangs fails the call (and the activity retries) instead of holding the activity until Temporal's
 * timeout. Each call also takes the Effect's signal, so an interrupted activity cancels its report.
 * The audit timestamp is taken here because this is a promise-based edge, outside the Effect clock.
 */
export function httpReporter(
  baseUrl: string,
  token: string,
  fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch,
  timeoutMs = 10_000
) {
  const post = async (path: string, body: unknown, signal?: AbortSignal) => {
    const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ingest-token": token },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    }))
    if (!res.ok) throw new Error(`ingest ${path} failed: ${res.status}`)
  }
  return {
    run: (u: RunUpdate, signal?: AbortSignal) => post("/runs", toRun(u), signal),
    audit: (e: AuditRecord, signal?: AbortSignal) =>
      post("/audit", { ...e, ts: new Date().toISOString() } satisfies AuditEntry, signal),
    event: (e: RunEvent, signal?: AbortSignal) => post("/events", e, signal),
    approval: (a: ApprovalRecord, signal?: AbortSignal) => post("/approvals", toApproval(a), signal)
  }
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

/** Over HTTP: what a worker calls to announce its agent. The control API drops fields it does not need. */
export async function postAgentRegistration(
  baseUrl: string,
  token: string,
  registration: AgentRegistration,
  fetchImpl: (url: string, init: RequestInit) => Response | Promise<Response> = fetch,
  signal: AbortSignal = AbortSignal.timeout(10_000)
): Promise<void> {
  const res = await Promise.resolve(fetchImpl(`${baseUrl}/internal/agents`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-token": token },
    body: JSON.stringify(registration),
    signal
  }))
  if (!res.ok) throw new Error(`agent registration failed: ${res.status}`)
}
