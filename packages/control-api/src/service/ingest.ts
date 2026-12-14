import {
  AgentRegistrationSchema,
  ApprovalSchema,
  AuditEntrySchema,
  RunEventSchema,
  RunSchema,
  TenantIdSchema
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { parse, store } from "./core"

/** A registration as the control API takes it in: the tenant is checked and branded. */
export const IngestRegistrationSchema = Schema.Struct({ ...AgentRegistrationSchema.fields, tenant: TenantIdSchema })

// Internal ingest (platform services reporting in). Bodies are decoded with the shared contracts, not cast.
export const ingestRun = Effect.fn("api.ingestRun")((body: unknown) =>
  Effect.flatMap(parse(RunSchema, body), (run) => store((s) => s.upsertRun(run)))
)
export const ingestAudit = Effect.fn("api.ingestAudit")((body: unknown) =>
  Effect.flatMap(parse(AuditEntrySchema, body), (e) => store((s) => s.appendAudit(e)))
)
export const ingestEvent = Effect.fn("api.ingestEvent")((body: unknown) =>
  Effect.flatMap(parse(RunEventSchema, body), (e) => store((s) => s.appendRunEvent(e)))
)
export const ingestApproval = Effect.fn("api.ingestApproval")((body: unknown) =>
  Effect.flatMap(parse(ApprovalSchema, body), (a) => Effect.asVoid(store((s) => s.insertApprovalIfAbsent(a)))) // retries must not reopen a decided approval
)
