import { approvalIdOf } from "@agent-platform/arc-runtime"
import {
  AgentRegistrationSchema,
  ApprovalSchema,
  AuditEntrySchema,
  RunEventSchema,
  RunIdSchema,
  RunSchema,
  type TenantId,
  TenantIdSchema
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { BadRequest, Conflict, Forbidden } from "../domain/errors"
import type { ApprovalStore, AuditStore, DefinitionStore, LedgerStore, RunStore } from "../store/store"
import { parse, store } from "./core"
import { requireRunOf } from "./own-run"
import { grantTurns } from "./turns"

/** A registration as the control API takes it in: the tenant is checked and branded. */
export const IngestRegistrationSchema = Schema.Struct({ ...AgentRegistrationSchema.fields, tenant: TenantIdSchema })

// Internal ingest (platform services reporting in). Bodies are decoded with the shared contracts, not cast.
// A report the store refuses (another tenant's run, or a run that has ended and this says otherwise) is dropped, not
// failed: the worker would only repeat it.
export const ingestRun = Effect.fn("api.ingestRun")(function*(scope: string | undefined, body: unknown) {
  const run = yield* parse(RunSchema, body)
  yield* requireRunOf(scope, run)
  const written = yield* store((s: RunStore) => s.upsertRun(run))
  // It ended, or waits for a person: its place, or its team's, is free. The report stands whatever comes of that, and a
  // sweep looks again.
  if (written && run.status !== "running" && run.status !== "queued") {
    yield* grantTurns(run.tenant).pipe(Effect.catch((e) => Effect.logWarning(`turns of ${run.tenant} not given`, e)))
  }
})
export const ingestAudit = Effect.fn("api.ingestAudit")((body: unknown) =>
  Effect.flatMap(parse(AuditEntrySchema, body), (e) => store((s: AuditStore) => s.appendAudit(e)))
)
export const ingestEvent = Effect.fn("api.ingestEvent")((body: unknown) =>
  Effect.flatMap(parse(RunEventSchema, body), (e) => store((s: RunStore) => s.appendRunEvent(e)))
)
const ClaimBody = Schema.Struct({
  tenant: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  tool: Schema.NonEmptyString
})
const DoneBody = Schema.Struct({
  tenant: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  result: Schema.Record(Schema.String, Schema.Unknown)
})
export const claimWrite = Effect.fn("api.claimWrite")((body: unknown) =>
  Effect.flatMap(parse(ClaimBody, body), (w) => store((s: LedgerStore) => s.claimWrite(w)))
)
export const completeWrite = Effect.fn("api.completeWrite")((body: unknown) =>
  Effect.flatMap(parse(DoneBody, body), (w) => store((s: LedgerStore) => s.completeWrite(w.tenant, w.key, w.result)))
)
/**
 * An approval belongs to its run: a run its tenant reported, under the id that run asks with, so no worker can take the
 * place of another run's approval. A retry changes nothing (it must not reopen a decided approval); an id another run or
 * tenant holds is refused, so the run that asked stops instead of waiting on a question nobody was shown.
 */
export const ingestApproval = Effect.fn("api.ingestApproval")(function*(body: unknown) {
  const a = yield* parse(ApprovalSchema, body)
  const run = yield* store((s: RunStore) => s.getRun(a.runId))
  if (run?.tenant !== a.tenant) return yield* Effect.fail(new Forbidden())
  const step = /-(\d+)$/.exec(a.id)?.[1]
  if (step === undefined || a.id !== approvalIdOf(a.runId, step)) {
    return yield* Effect.fail(new BadRequest({ reason: "not an approval id of this run" }))
  }
  if (yield* store((s: ApprovalStore) => s.insertApprovalIfAbsent(a))) return
  const kept = yield* store((s: ApprovalStore) => s.getApproval(a.id))
  if (kept?.runId !== a.runId || kept.tenant !== a.tenant) {
    return yield* Effect.fail(new Conflict({ reason: "this approval id is taken" }))
  }
})

/**
 * A worker's credential belongs to one tenant: what it reports or reads is that tenant's. `scope` is that tenant, or
 * undefined for the one development credential that is not tied to any. Anything else is Forbidden.
 */
const TenantOfBody = Schema.Struct({ tenant: Schema.String })
const RunOfBody = Schema.Struct({ runId: RunIdSchema })

export const withinTenant = (scope: string | undefined, tenant: string) =>
  scope === undefined || scope === tenant ? Effect.void : Effect.fail(new Forbidden())

/** The body names a tenant, and it is the credential's. */
export const bodyWithinTenant = Effect.fn("api.bodyWithinTenant")(function*(scope: string | undefined, body: unknown) {
  if (scope === undefined) return
  const { tenant } = yield* parse(TenantOfBody, body)
  yield* withinTenant(scope, tenant)
})

/** The body names a run, and that run is the credential's tenant's. A run no one has reported is nobody's. */
export const bodyWithinRun = Effect.fn("api.bodyWithinRun")(function*(scope: string | undefined, body: unknown) {
  if (scope === undefined) return
  const { runId } = yield* parse(RunOfBody, body)
  const run = yield* store((s: RunStore) => s.getRun(runId))
  if (run === undefined || run.tenant !== scope) return yield* Effect.fail(new Forbidden())
})
