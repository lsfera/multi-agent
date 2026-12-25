import { runTrace } from "@agent-platform/arc-runtime"
import { Effect } from "effect"
import type { AuditEntry } from "../domain/types"
import type { PackUpload, PackWrite, Store, TenantAuditEntry } from "./store"

/** Store decorator: every audit entry that was stored is also logged, in the trace of the run it belongs to. */
export function withAuditLog(inner: Store): Store {
  const say = (runId: string, e: TenantAuditEntry) =>
    Effect.logInfo("audit recorded").pipe(Effect.annotateLogs({ runId, step: e.step, outcome: e.outcome }))
  const log = (e: AuditEntry) =>
    say(e.runId, e).pipe(
      Effect.withSpan("audit.recorded", {
        parent: runTrace(e.runId),
        attributes: { "arc.run_id": e.runId, "arc.audit.step": e.step }
      })
    )
  /** One that belongs to no run (settings, grants) stays in the request's trace. */
  const logOfTenant = (e: TenantAuditEntry) => say("-", e)
  return {
    ...inner,
    appendAudit: (e: AuditEntry) => inner.appendAudit(e).pipe(Effect.tap(() => log(e))),
    appendAuditOnce: (e: AuditEntry) =>
      inner.appendAuditOnce(e).pipe(Effect.tap((wrote) => wrote ? log(e) : Effect.void)),
    appendTenantAudit: (tenant, e) => inner.appendTenantAudit(tenant, e).pipe(Effect.tap(() => logOfTenant(e))),
    // Written with the pack, in its transaction.
    installPack: (w: PackWrite) =>
      inner.installPack(w).pipe(Effect.tap((wrote) => wrote ? logOfTenant(w.audit) : Effect.void)),
    removePack: (install, e) =>
      inner.removePack(install, e).pipe(Effect.tap((wrote) => wrote ? logOfTenant(e) : Effect.void)),
    detachPack: (tenant, id, e) =>
      inner.detachPack(tenant, id, e).pipe(Effect.tap((wrote) => wrote ? logOfTenant(e) : Effect.void)),
    putPackUpload: (u: PackUpload, e) => inner.putPackUpload(u, e).pipe(Effect.tap(() => logOfTenant(e))),
    deletePackUpload: (tenant, id, e) =>
      inner.deletePackUpload(tenant, id, e).pipe(Effect.tap((wrote) => wrote ? logOfTenant(e) : Effect.void))
  }
}
