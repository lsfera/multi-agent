import { Schema } from "effect"

// One definition of what crosses the runtime <-> control API boundary. The runtime reports `RunUpdate`,
// `AuditRecord` and `ApprovalRecord`; the control API stores `Run`, `AuditEntry` and `Approval` and decodes the
// stored shapes at its ingest endpoints. Types are derived (`typeof X.Type`), so shape and validator cannot drift.
// Runs, audit entries and approvals hold ids and amounts only, never payload content. The run record (`RunEvent`, at
// the end) is the one stored shape that holds content.

/** Ids and amounts shown on a run or an approval. */
export const SummarySchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))

export const RunStatusSchema = Schema.Literals([
  "running",
  "waiting_approval",
  /** A conversation waiting for the person to answer. */
  "waiting_input",
  "succeeded",
  "failed",
  "cancelled"
])
export const RunOutcomeSchema = Schema.Literals([
  "succeeded",
  "rejected",
  "approval_timeout",
  "denied",
  "escalated",
  "parked",
  "step_limit",
  "budget_exceeded",
  /** The person the agent asked did not answer in time. */
  "input_timeout",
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
  /** The agent talks with a person: it may ask and wait for the answer. */
  conversation: Schema.optional(Schema.Boolean),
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

// The run record: what a run was given, what the models were asked and answered, what policy said, and what was done
// and said. It is what a person reads back afterwards, so it holds content. It is written as the run goes, and a step
// whose record cannot be written is not carried out.

const JsonObject = Schema.Record(Schema.String, Schema.Unknown)

/** One request to a model, and the answer when there was one. */
export const ModelCallSchema = Schema.Struct({
  provider: Schema.optional(Schema.String),
  model: Schema.String,
  system: Schema.String,
  user: Schema.String,
  tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, inputSchema: JsonObject })),
  response: Schema.optional(Schema.Struct({
    call: Schema.optional(Schema.Struct({ name: Schema.String, input: JsonObject })),
    text: Schema.String,
    stop: Schema.String,
    usage: Schema.Struct({ inputTokens: Schema.Number, outputTokens: Schema.Number })
  })),
  /** Where the request was made from. */
  ranIn: Schema.Literals(["worker", "box"]),
  durationMs: Schema.Number
})

const recorded = {
  /** Unique, so a report that is sent twice is stored once. */
  id: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  ts: Schema.String,
  step: Schema.optional(Schema.Number),
  /** Which attempt at the step this was: a retry is a record of its own. */
  attempt: Schema.Number
}

export const RunEventSchema = Schema.Union([
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("input"),
    agentId: Schema.String,
    requester: Schema.String,
    input: JsonObject
  }),
  /** The agent decided on a step: the model calls made for it and what they were read as. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("model"),
    calls: Schema.Array(ModelCallSchema),
    proposal: Schema.optional(JsonObject),
    /** Why there is no proposal. Our own words: never the text of an error, which can quote a credential. */
    problem: Schema.optional(Schema.String),
    durationMs: Schema.Number
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("policy"),
    tool: Schema.String,
    args: JsonObject,
    decision: Schema.optional(Schema.Literals(["allow", "deny", "require_approval"])),
    problem: Schema.optional(Schema.String)
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("approval"),
    approvalId: Schema.String,
    tool: Schema.String,
    args: JsonObject,
    amount: Schema.Number
  }),
  /** Written before the tool is called. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("tool_call"),
    tool: Schema.String,
    args: JsonObject,
    sideEffect: Schema.Literals(["none", "read", "write"]),
    approved: Schema.Boolean,
    idempotencyKey: Schema.String
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("tool_result"),
    tool: Schema.String,
    ok: Schema.Boolean,
    result: Schema.optional(JsonObject),
    problem: Schema.optional(Schema.String),
    durationMs: Schema.Number
  }),
  /** Something said in a conversation: by the agent to the person, or by the person to the agent. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("message"),
    from: Schema.Literals(["user", "agent"]),
    text: Schema.String,
    by: Schema.optional(Schema.String)
  })
])

export type ModelCall = typeof ModelCallSchema.Type
export type RunEvent = typeof RunEventSchema.Type
