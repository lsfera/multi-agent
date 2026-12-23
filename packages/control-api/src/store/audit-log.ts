import { runTrace } from "@agent-platform/arc-runtime"
import { Effect } from "effect"
import type { AuditEntry } from "../domain/types"
import type { PackUpload, PackWrite, Store } from "./store"

/** Store decorator: every audit entry that was stored is also logged, in the trace of the run it belongs to. */
export function withAuditLog(inner: Store): Store {
  const log = (e: AuditEntry) => {
    const logged = Effect.logInfo("audit recorded").pipe(
      Effect.annotateLogs({ runId: e.runId, step: e.step, outcome: e.outcome })
    )
    // "-" marks an entry that belongs to no run (settings, grants): it stays in the request's trace.
    return e.runId === "-" ? logged : logged.pipe(
      Effect.withSpan("audit.recorded", {
        parent: runTrace(e.runId),
        attributes: { "arc.run_id": e.runId, "arc.audit.step": e.step }
      })
    )
  }
  return {
    ...inner,
    appendAudit: (e: AuditEntry) => inner.appendAudit(e).pipe(Effect.tap(() => log(e))),
    appendAuditOnce: (e: AuditEntry) =>
      inner.appendAuditOnce(e).pipe(Effect.tap((wrote) => wrote ? log(e) : Effect.void)),
    // Written with the pack, in its transaction.
    installPack: (w: PackWrite) => inner.installPack(w).pipe(Effect.tap((wrote) => wrote ? log(w.audit) : Effect.void)),
    removePack: (install, e) => inner.removePack(install, e).pipe(Effect.tap((wrote) => wrote ? log(e) : Effect.void)),
    detachPack: (tenant, id, e) =>
      inner.detachPack(tenant, id, e).pipe(Effect.tap((wrote) => wrote ? log(e) : Effect.void)),
    putPackUpload: (u: PackUpload, e) => inner.putPackUpload(u, e).pipe(Effect.tap(() => log(e))),
    deletePackUpload: (tenant, id, e) =>
      inner.deletePackUpload(tenant, id, e).pipe(Effect.tap((wrote) => wrote ? log(e) : Effect.void))
  }
}
