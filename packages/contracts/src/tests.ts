import { Schema } from "effect"

// A test of an agent, kept from one of its runs: what the run was given, what each tool answered and what the person
// said, in order, and what the run must end with. Running it is a trial whose tools are answered from this recording:
// the model is live, nothing reaches an API. It holds content, as the run record it comes from does.

const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
const JsonObject = Schema.Record(Schema.String, Schema.Unknown)

/** What one tool call was answered with, matched again by tool and arguments. */
export const RecordedCallSchema = Schema.Union([
  Schema.Struct({ tool: Schema.String, args: JsonObject, ok: Schema.Literal(true), result: JsonObject }),
  Schema.Struct({ tool: Schema.String, args: JsonObject, ok: Schema.Literal(false), problem: Schema.String })
])

export const RecordingSchema = Schema.Struct({
  calls: Schema.Array(RecordedCallSchema),
  /** What the person said after the first message, in order. */
  replies: Schema.Array(Schema.String),
  /** How the calls that needed a person's approval were decided. */
  approvals: Schema.Array(Schema.Struct({ tool: Schema.String, args: JsonObject, approved: Schema.Boolean }))
})

/** `equals`: the same value. `same_items`: a comma separated list with the same items, in any order. `contains`: as text. */
export const MatchSchema = Schema.Literals(["equals", "same_items", "contains"])
export const ExpectationsSchema = Schema.Record(Schema.String, Schema.Struct({ match: MatchSchema, value: Scalar }))

/** What the run must end with: an answer whose fields hold, or (a trial) the write it stops at, whose arguments hold. */
export const TestEndSchema = Schema.Union([
  Schema.Struct({ of: Schema.Literal("answer") }),
  Schema.Struct({ of: Schema.Literal("write"), tool: Schema.String })
])

export const AgentTestSchema = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/)),
  agentId: Schema.NonEmptyString,
  name: Schema.String.check(Schema.isMaxLength(100)),
  /** The run it was kept from. */
  fromRun: Schema.String,
  input: Schema.Record(Schema.String, Scalar),
  recording: RecordingSchema,
  ends: TestEndSchema,
  expect: ExpectationsSchema
})

export type RecordedCall = typeof RecordedCallSchema.Type
export type Recording = typeof RecordingSchema.Type
export type Match = typeof MatchSchema.Type
export type Expectations = typeof ExpectationsSchema.Type
export type TestEnd = typeof TestEndSchema.Type
export type AgentTest = typeof AgentTestSchema.Type
