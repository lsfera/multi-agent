import { Schema } from "effect"
import { ApprovalIdSchema, RunIdSchema, TenantIdSchema } from "./ids"

export * from "./ids"
export * from "./tests"
export * from "./wire"

// One definition of what crosses the runtime <-> control API boundary. The runtime reports `RunUpdate`,
// `AuditRecord` and `ApprovalRecord`; the control API stores `Run`, `AuditEntry` and `Approval` and decodes the
// stored shapes at its ingest endpoints. Types are derived (`typeof X.Type`), so shape and validator cannot drift.
// Runs, audit entries and approvals hold ids and amounts only, never payload content. The run record (`RunEvent`, at
// the end) is the one stored shape that holds content.

/** Ids and amounts shown on a run or an approval. */
export const SummarySchema = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]))

export const RunStatusSchema = Schema.Literals([
  /** Started, and waiting for its turn: its tenant or its job has as many runs at work as it may (`concurrentRuns`). */
  "queued",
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
  "cancelled",
  /** A trial reached a write: the call it would have made is recorded, and nothing was written. */
  "would_write",
  /** A test needed what its recording does not have: a call, a reply or an approval. Nothing was called. */
  "unrecorded"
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
  summary: SummarySchema,
  /** Started to try an agent or a release: it writes nothing. */
  trial: Schema.optional(Schema.Boolean),
  /** A member's run: the run of the lead that started it. */
  parent: Schema.optional(Schema.String)
})
export const AuditRecordSchema = Schema.Struct({ runId: Schema.String, step: Schema.String, outcome: Schema.String })
/** How long a run waits for a person's answer, from when it asked. After that it ends, and does nothing more. */
const WaitMsSchema = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))
export const ApprovalRecordSchema = Schema.Struct({
  id: Schema.String,
  runId: Schema.String,
  tenant: Schema.String,
  requester: Schema.String,
  agentId: Schema.String,
  tool: Schema.String,
  toolDescription: Schema.String,
  amount: Schema.Number,
  summary: SummarySchema,
  waitMs: Schema.optional(WaitMsSchema)
})

// Stored by the control API (and the body of its internal ingest endpoints).
export const RunSchema = Schema.Struct({
  id: RunIdSchema,
  tenant: TenantIdSchema,
  agentId: Schema.String,
  status: RunStatusSchema,
  outcome: Schema.optional(Schema.String),
  startedAt: Schema.String,
  requester: Schema.String,
  summary: SummarySchema,
  /** Started to try an agent or a release: it writes nothing. */
  trial: Schema.optional(Schema.Boolean),
  /** A member's run: the run of the lead that started it. */
  parent: Schema.optional(RunIdSchema)
})
export const AuditEntrySchema = Schema.Struct({
  runId: Schema.String,
  ts: Schema.String,
  step: Schema.String,
  outcome: Schema.String
})
export const ApprovalSchema = Schema.Struct({
  id: ApprovalIdSchema,
  runId: RunIdSchema,
  tenant: TenantIdSchema,
  requester: Schema.String,
  amount: Schema.Number,
  /** Which tool call is waiting, and what an approver should see about it (from the tool descriptor). */
  tool: Schema.optional(Schema.String),
  toolDescription: Schema.optional(Schema.String),
  summary: Schema.optional(SummarySchema),
  status: ApprovalStatusSchema,
  /** Said by the platform when it keeps the approval. */
  askedAt: Schema.optional(Schema.String),
  /** Said by the run's worker; none of an approval asked for by a worker of before. */
  waitMs: Schema.optional(WaitMsSchema),
  decidedBy: Schema.optional(Schema.String),
  decidedAt: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String)
})

/** The answer to a run that asks for its turn. Not granted: it waits, and is told when to ask again. */
export const TurnSchema = Schema.Struct({ granted: Schema.Boolean })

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
  /** The agents it may hand tasks to. Set: it is a lead. */
  team: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The agents elsewhere it may ask. */
  peers: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The skills it may read. */
  skills: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** Set for an agent made in the console: the API ignores it once that agent is deleted. */
  source: Schema.optional(Schema.Literals(["console"])),
  /** How long this worker has served this version. Of two versions, the one a worker began to serve last counts. */
  servedForMs: Schema.optional(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))),
  /** Which worker says so: a name it gives itself at start, so that its later word can correct an earlier one. */
  worker: Schema.optional(Schema.String.check(Schema.isMaxLength(100))),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  tools: Schema.Array(Schema.Struct({
    name: Schema.NonEmptyString,
    description: Schema.String,
    sideEffect: Schema.Literals(["none", "read", "write"]),
    classification: Schema.NonEmptyString,
    capability: Schema.NonEmptyString,
    idempotent: Schema.optional(Schema.Boolean),
    atMostOnce: Schema.optional(Schema.Boolean),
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
const Count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
const Millis = Schema.Number.check(Schema.isGreaterThanOrEqualTo(0))
/** An instant as `Date.toISOString` writes it. */
const Instant = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/))

/** Why a model stopped. The same values as the model gateway's. */
export const ModelStopSchema = Schema.Literals(["tool_call", "end", "max_tokens", "refusal"])

/** What a model answered: at most one tool call, the text, why it stopped and what it cost. The gateway's response. */
export const ModelResponseSchema = Schema.Struct({
  /** The tool the model chose, if any. At most one: the gateway asks for sequential calls. */
  call: Schema.optional(Schema.Struct({ name: Schema.String, input: JsonObject })),
  text: Schema.String,
  stop: ModelStopSchema,
  usage: Schema.Struct({ inputTokens: Count, outputTokens: Count })
})

/** One request to a model, and the answer when there was one. */
export const ModelCallSchema = Schema.Struct({
  provider: Schema.optional(Schema.String),
  model: Schema.String,
  system: Schema.String,
  user: Schema.String,
  tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, inputSchema: JsonObject })),
  response: Schema.optional(ModelResponseSchema),
  /** Where the request was made from. */
  ranIn: Schema.Literals(["worker", "box"]),
  durationMs: Millis
})

const recorded = {
  /** Unique, so a report that is sent twice is stored once. */
  id: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
  ts: Instant,
  step: Schema.optional(Count),
  /** Which attempt at the step this was: a retry is a record of its own. */
  attempt: Count
}

// An entry that says how something went is either a success or a problem, never both and never neither: each is a
// variant of its own.

/** Why something has no result, in our own words: never the text of an error, which can quote a credential. */
const problem = { problem: Schema.String }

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
    proposal: JsonObject,
    durationMs: Millis
  }),
  /** The agent could not decide on a step. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("model"),
    calls: Schema.Array(ModelCallSchema),
    ...problem,
    durationMs: Millis
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("policy"),
    tool: Schema.String,
    args: JsonObject,
    decision: Schema.Literals(["allow", "deny", "require_approval"])
  }),
  /** Policy could not decide: the call was not made. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("policy"),
    tool: Schema.String,
    args: JsonObject,
    ...problem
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
    idempotencyKey: Schema.String,
    /** A test: answered from its recording, so nothing was called. */
    replayed: Schema.optional(Schema.Literal(true))
  }),
  /** A test needed what its recording does not have. Nothing was called, and the run ended there. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("not_recorded"),
    what: Schema.Literals(["call", "reply", "approval"]),
    tool: Schema.String,
    args: JsonObject
  }),
  /** A trial reached a write: the call it would have made. Nothing was called. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("would_write"),
    tool: Schema.String,
    args: JsonObject
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("tool_result"),
    tool: Schema.String,
    ok: Schema.Literal(true),
    result: JsonObject,
    durationMs: Millis
  }),
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("tool_result"),
    tool: Schema.String,
    ok: Schema.Literal(false),
    ...problem,
    durationMs: Millis
  }),
  /** A lead hands tasks to its team: what each was asked, and the run it got. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("delegation"),
    tasks: Schema.Array(Schema.Struct({
      agent: Schema.String,
      task: Schema.String,
      /** The member's run; for a peer, what names the request. */
      runId: Schema.String,
      /** A task for a peer: an agent elsewhere, with no run here. */
      peer: Schema.optional(Schema.Boolean)
    })),
    decision: Schema.Literals(["allow", "deny", "require_approval"])
  }),
  /** How a task asked of a peer (an agent elsewhere) ended, or that it was given up on. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("peer"),
    peer: Schema.String,
    /** Which task of the delegation it was: its `runId` there. Entries written before it was noted have none. */
    call: Schema.optional(Schema.String),
    taskId: Schema.String,
    status: Schema.String,
    output: Schema.optional(Schema.Record(Schema.String, Schema.Unknown))
  }),
  /** Something said in a conversation: by the agent to the person, or by the person to the agent. */
  Schema.Struct({
    ...recorded,
    kind: Schema.Literal("message"),
    from: Schema.Literals(["user", "agent"]),
    text: Schema.String,
    by: Schema.optional(Schema.String),
    /** Of a question to the person. */
    waitMs: Schema.optional(WaitMsSchema)
  })
])

export type ModelCall = typeof ModelCallSchema.Type
export type RunEvent = typeof RunEventSchema.Type

/** Everything there is to show about one run, as far as the reader may see and do it (the control API's answer). */
export const RunDetailSchema = Schema.Struct({
  run: RunSchema,
  audit: Schema.Array(AuditEntrySchema),
  /** The run record, in the order it was written. */
  events: Schema.Array(RunEventSchema),
  /** The approvals it asked for. `canDecide`: still pending, and this reader may decide it. */
  approvals: Schema.Array(Schema.Struct({ ...ApprovalSchema.fields, canDecide: Schema.optional(Schema.Boolean) })),
  canKill: Schema.Boolean,
  /** This reader may keep the run as a test of its agent: it ended with an answer, or (a trial) at a write. */
  canKeepTest: Schema.optional(Schema.Boolean),
  /** Present when this reader started the run: they may end it, and answer the question at `question` if there is one. */
  reply: Schema.optional(Schema.Struct({ question: Schema.optional(Schema.Number) })),
  /** The run's trace, and where to open it when the deployment says. */
  trace: Schema.Struct({ id: Schema.String, url: Schema.optional(Schema.String) })
})
export type RunDetail = typeof RunDetailSchema.Type

/**
 * A run in a list. `about`: the first few plain values it was started with, shortened, from its record; so only whoever
 * may read the run is given them.
 */
export const ListedRunSchema = Schema.Struct({
  ...RunSchema.fields,
  about: Schema.optional(
    Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))
  )
})
export const RunsSchema = Schema.Array(ListedRunSchema)
export type ListedRun = typeof ListedRunSchema.Type
export * from "./run-ids"
export * from "./view-types"
export * from "./views"
