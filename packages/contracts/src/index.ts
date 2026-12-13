import { Schema } from "effect"

// One definition of what crosses the runtime <-> control API boundary. The runtime reports `RunUpdate`,
// `AuditRecord` and `ApprovalRecord`; the control API stores `Run`, `AuditEntry` and `Approval` and decodes the
// stored shapes at its ingest endpoints. Types are derived (`typeof X.Type`), so shape and validator cannot drift.
// Ids and amounts only, never payload content.

/** Ids and amounts shown on a run or an approval. */
export const SummarySchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))

export const RunStatusSchema = Schema.Literals(["running", "waiting_approval", "succeeded", "failed", "cancelled"])
export const RunOutcomeSchema = Schema.Literals([
  "succeeded",
  "rejected",
  "approval_timeout",
  "denied",
  "escalated",
  "parked",
  "step_limit",
  "budget_exceeded",
  "cancelled"
])
export const ApprovalStatusSchema = Schema.Literals(["pending", "approved", "rejected"])

// Reported by the runtime.
export const RunUpdateSchema = Schema.Struct({
  runId: Schema.String,
  tenant: Schema.String,
  agentId: Schema.String,
  requester: Schema.String,
  status: RunStatusSchema,
  outcome: Schema.optional(RunOutcomeSchema),
  startedAt: Schema.String,
  summary: SummarySchema
})
export const AuditRecordSchema = Schema.Struct({ runId: Schema.String, step: Schema.String, outcome: Schema.String })
export const ApprovalRecordSchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  tenant: Schema.String,
  requester: Schema.String,
  agentId: Schema.String,
  tool: Schema.String,
  toolDescription: Schema.String,
  amount: Schema.Number,
  summary: SummarySchema
})

// Stored by the control API (and the body of its internal ingest endpoints).
export const RunSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  tenant: Schema.NonEmptyString,
  agentId: Schema.String,
  status: RunStatusSchema,
  outcome: Schema.optional(Schema.String),
  startedAt: Schema.String,
  requester: Schema.String,
  summary: SummarySchema
})
export const AuditEntrySchema = Schema.Struct({
  runId: Schema.String,
  ts: Schema.String,
  step: Schema.String,
  outcome: Schema.String
})
export const ApprovalSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  runId: Schema.String,
  tenant: Schema.NonEmptyString,
  requester: Schema.String,
  amount: Schema.Number,
  /** Which tool call is waiting, and what an approver should see about it (from the tool descriptor). */
  tool: Schema.optional(Schema.String),
  toolDescription: Schema.optional(Schema.String),
  summary: Schema.optional(SummarySchema),
  status: ApprovalStatusSchema,
  decidedBy: Schema.optional(Schema.String),
  decidedAt: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String)
})

export type RunStatus = typeof RunStatusSchema.Type
export type RunOutcome = typeof RunOutcomeSchema.Type
export type ApprovalStatus = typeof ApprovalStatusSchema.Type
export type RunUpdate = typeof RunUpdateSchema.Type
export type AuditRecord = typeof AuditRecordSchema.Type
export type ApprovalRecord = typeof ApprovalRecordSchema.Type
export type Run = typeof RunSchema.Type
export type AuditEntry = typeof AuditEntrySchema.Type
export type Approval = typeof ApprovalSchema.Type

// A worker announcing the agent it runs, so the console knows it (body of the control API's agent ingest endpoint).
const PositiveInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))
export const AgentRegistrationSchema = Schema.Struct({
  tenant: Schema.NonEmptyString,
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: Schema.NonEmptyString,
  specHash: Schema.optional(Schema.NonEmptyString),
  /** The spec that hash is of, for the API to keep. Decoded there, and refused if it does not match the hash. */
  spec: Schema.optional(Schema.Unknown),
  /** The version of each API integration the worker serves the agent with. */
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.NonEmptyString)),
  /** Set for an agent made in the console: the API ignores it once that agent is deleted. */
  source: Schema.optional(Schema.Literals(["console"])),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  tools: Schema.Array(Schema.Struct({
    name: Schema.NonEmptyString,
    description: Schema.String,
    sideEffect: Schema.Literals(["none", "read", "write"]),
    classification: Schema.NonEmptyString,
    capability: Schema.NonEmptyString,
    idempotent: Schema.optional(Schema.Boolean),
    summaryFields: Schema.optional(Schema.Array(Schema.String)),
    amountField: Schema.optional(Schema.String)
  })),
  limits: Schema.Struct({ maxSteps: PositiveInt, approvalTimeoutMs: PositiveInt })
})
export type AgentRegistration = typeof AgentRegistrationSchema.Type
