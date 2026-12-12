import { Schema } from "effect";

// Effect Schema at the edges of the runtime: what a brain may propose, what a run needs to start.
const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean]);
export const ArgsSchema = Schema.Record(Schema.String, Scalar);

export const ProposalSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal("tool"), tool: Schema.NonEmptyString, args: ArgsSchema }),
  Schema.Struct({ type: Schema.Literal("finish"), output: Schema.Record(Schema.String, Schema.Unknown) }),
]);

const Positive = Schema.Number.check(Schema.isGreaterThan(0));

export const RunInputSchema = Schema.Struct({
  agentId: Schema.NonEmptyString,
  tenant: Schema.NonEmptyString,
  requester: Schema.NonEmptyString,
  input: ArgsSchema,
  approvalTimeoutMs: Schema.optional(Positive),
});

export const ToolDescriptorSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.String,
  sideEffect: Schema.Literals(["none", "read", "write"]),
  classification: Schema.Literals(["public", "internal", "confidential", "restricted"]),
  capability: Schema.NonEmptyString,
  parameters: Schema.Record(Schema.String, Schema.Struct({
    type: Schema.Literals(["string", "number", "boolean"]),
    required: Schema.optional(Schema.Boolean),
  })),
  idempotent: Schema.optional(Schema.Boolean),
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  amountField: Schema.optional(Schema.String),
});

export const AgentDeclarationSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: Schema.NonEmptyString,
  tools: Schema.Array(ToolDescriptorSchema),
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  limits: Schema.Struct({ maxSteps: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)), approvalTimeoutMs: Positive }),
});
