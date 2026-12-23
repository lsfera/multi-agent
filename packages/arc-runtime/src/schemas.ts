import { ClassificationSchema, RecordingSchema, RiskTierSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { MAX_TASKS } from "./signals"

// Effect Schema is the single source of truth for the runtime's data shapes: the types in types.ts are derived
// from these (`typeof X.Type`), so a declaration, a proposal and a run input cannot drift from their validators.
const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
export const ArgsSchema = Schema.Record(Schema.String, Scalar)

const Positive = Schema.Number.check(Schema.isGreaterThan(0))

/** Model tokens a brain spent on one proposal. Scripted brains omit it; LLM brains report it so the run can enforce a token budget. */
export const UsageSchema = Schema.Struct({
  inputTokens: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  outputTokens: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
})

/** What a brain says about why it took a step. Kept with the step, so later steps and a reader of the history can see it. */
const Note = Schema.optional(Schema.String)

export const ProposalSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("tool"),
    tool: Schema.NonEmptyString,
    args: ArgsSchema,
    note: Note,
    usage: Schema.optional(UsageSchema)
  }),
  Schema.Struct({
    type: Schema.Literal("finish"),
    output: Schema.Record(Schema.String, Schema.Unknown),
    note: Note,
    usage: Schema.optional(UsageSchema)
  }),
  // A conversational agent says something to the person and waits for the answer.
  Schema.Struct({
    type: Schema.Literal("ask"),
    message: Schema.NonEmptyString,
    note: Note,
    usage: Schema.optional(UsageSchema)
  }),
  // A lead agent hands tasks to members of its team, which work at the same time.
  Schema.Struct({
    type: Schema.Literal("delegate"),
    tasks: Schema.Array(Schema.Struct({ agent: Schema.NonEmptyString, task: Schema.NonEmptyString }))
      .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TASKS)),
    note: Note,
    usage: Schema.optional(UsageSchema)
  }),
  // The brain got an answer it cannot act on. The workflow may tell it what was wrong and ask again.
  Schema.Struct({
    type: Schema.Literal("invalid"),
    problem: Schema.NonEmptyString,
    tool: Schema.optional(Schema.NonEmptyString),
    note: Note,
    usage: Schema.optional(UsageSchema)
  })
])

/** The versions of an agent: its spec and the APIs it reads. */
const VersionsSchema = Schema.Struct({
  agent: Schema.optional(Schema.NonEmptyString),
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.NonEmptyString))
})

export const RunInputSchema = Schema.Struct({
  agentId: Schema.NonEmptyString,
  tenant: Schema.NonEmptyString,
  requester: Schema.NonEmptyString,
  input: ArgsSchema,
  /** The job this run belongs to, when it was started from one: keys bound to it apply. */
  jobId: Schema.optional(Schema.NonEmptyString),
  /** Which version of that job this run was started from. Recorded on the run. */
  jobVersion: Schema.optional(Schema.NonEmptyString),
  /**
   * The release a manager admitted for that job: the run goes on only when the worker serves this agent and these API
   * versions. Its hash (`id`) is recorded on the run.
   */
  release: Schema.optional(Schema.Struct({
    /** For a lead: the versions of each member, which its member runs are held to. */
    team: Schema.optional(Schema.Record(Schema.String, VersionsSchema)),
    id: Schema.NonEmptyString,
    agent: Schema.optional(Schema.NonEmptyString),
    integrations: Schema.optional(Schema.Record(Schema.String, Schema.NonEmptyString))
  })),
  /**
   * A trial: the run reads and asks as any other, and stops at the first write, recording the call it would have made.
   * `agent`: the version of the agent being tried; a worker serving another one does not carry the run out.
   */
  trial: Schema.optional(Schema.Struct({ agent: Schema.optional(Schema.NonEmptyString) })),
  /** Started by another agent's call: how many calls led here. Policy sees the run that much deeper. */
  hops: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
  /**
   * A test (always a trial too): its tools are answered from the recording and never called, the person's replies and
   * the approvals come from it as well. `test`: the test's version, recorded on the run.
   */
  replay: Schema.optional(Schema.Struct({ test: Schema.NonEmptyString, recording: RecordingSchema })),
  approvalTimeoutMs: Schema.optional(Positive),
  inputTimeoutMs: Schema.optional(Positive),
  /** Set on a run a lead agent started for a member of its team. `expect`: the member's versions as the lead saw them. */
  parent: Schema.optional(Schema.Struct({
    runId: Schema.NonEmptyString,
    step: Schema.Number,
    depth: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(1)),
    expect: Schema.optional(VersionsSchema)
  })),
  /** A member's share of its lead's token budget. The smaller of this and the agent's own limit holds. */
  maxTotalTokens: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
  /**
   * Write tools whose human approval a manager waived for this run (scheduled runs of an admitted job only). Policy still
   * decides everything else: hard caps, classification and budget forbids apply, and the last gate checks again.
   */
  approvalWaivers: Schema.optional(Schema.Array(Schema.NonEmptyString))
})

export const SideEffectSchema = Schema.Literals(["none", "read", "write"])
export { ClassificationSchema, RiskTierSchema }
/** One declared argument of a tool. Required unless `required: false`. */
export const ParamSpecSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  required: Schema.optional(Schema.Boolean),
  /** Shown to a model that chooses the arguments. Never used for policy. */
  description: Schema.optional(Schema.String),
  /** Closed set of allowed values (string parameters). The runtime rejects any other value before policy runs. */
  enum: Schema.optional(Schema.Array(Schema.String))
})

/** Pure data, so the console, the policy engine and the audit trail can all read it. */
export const ToolDescriptorSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.String,
  sideEffect: SideEffectSchema,
  classification: ClassificationSchema,
  /** Capability an agent must hold to call this tool. */
  capability: Schema.NonEmptyString,
  /**
   * The arguments this tool accepts, by name. The runtime rejects a call with a missing, mistyped or extra
   * argument before policy runs, so tool code never sees `"undefined"` or `NaN` from a coerced value.
   */
  parameters: Schema.Record(Schema.String, ParamSpecSchema),
  /** Required for write tools: the implementation honors the idempotency key. */
  idempotent: Schema.optional(Schema.Boolean),
  /** A write its system cannot tell from a repeat: called once, never retried, and its approval is never waived. */
  atMostOnce: Schema.optional(Schema.Boolean),
  /** How long one call may take, for a read slower than the usual (workflow.ts). */
  timeoutMs: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(30_000))),
  /** Argument names shown to approvers and reported on the run (ids and amounts only, never free text). */
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  /** Argument holding the amount (money, quantity) that policy rules and approvals look at. */
  amountField: Schema.optional(Schema.String)
})

export const AgentDeclarationSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: RiskTierSchema,
  /** It talks with a person: it may ask and wait for the answer. */
  conversation: Schema.optional(Schema.Boolean),
  /** Hash of the spec this declaration was compiled from. Reported on every run, so a run can be traced to the exact spec. */
  specHash: Schema.optional(Schema.NonEmptyString),
  /** The version of each API integration the agent reads, by id. Recorded on every run, which is held to them. */
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.NonEmptyString)),
  tools: Schema.Array(ToolDescriptorSchema),
  /** The agents this one may hand tasks to. Set: it is a lead. */
  team: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The agents elsewhere it may ask. Their versions are with its sources' (`integrations`, as `peer:<id>`). */
  peers: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The skills it may read. Their versions are with its sources' (`integrations`, as `skill:<id>`). */
  skills: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /** The versions of those agents, as a run of the lead found them. Its member runs are held to them. */
  members: Schema.optional(Schema.Record(Schema.String, VersionsSchema)),
  /** Defaults to the capabilities of all declared tools. Declare fewer to enforce least privilege. */
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  limits: Schema.Struct({
    maxSteps: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
    approvalTimeoutMs: Positive,
    /** How long a conversation waits for the person. Default 30 minutes. */
    inputTimeoutMs: Schema.optional(Positive),
    /** Optional cap on model tokens (input plus output) for the whole run. */
    maxTotalTokens: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
    /** How many mistakes per run are fed back to the brain before the run ends as it otherwise would. Default 0. */
    maxRepairs: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
  })
})
