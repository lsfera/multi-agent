import { Schema } from "effect";

// Effect Schema at the edges of the runtime: what a brain may propose, what a run needs to start.
const Scalar = Schema.Union(Schema.String, Schema.Number, Schema.Boolean);
export const ArgsSchema = Schema.Record({ key: Schema.String, value: Scalar });

export const ProposalSchema = Schema.Union(
  Schema.Struct({ type: Schema.Literal("tool"), tool: Schema.NonEmptyString, args: ArgsSchema }),
  Schema.Struct({ type: Schema.Literal("finish"), output: Schema.Record({ key: Schema.String, value: Schema.Unknown }) }),
);

export const RunInputSchema = Schema.Struct({
  agentId: Schema.NonEmptyString,
  tenant: Schema.NonEmptyString,
  requester: Schema.NonEmptyString,
  input: ArgsSchema,
  approvalTimeoutMs: Schema.optional(Schema.Number.pipe(Schema.positive())),
});

export const ToolDescriptorSchema = Schema.Struct({
  name: Schema.NonEmptyString,
  description: Schema.String,
  sideEffect: Schema.Literal("none", "read", "write"),
  classification: Schema.Literal("public", "internal", "confidential", "restricted"),
  capability: Schema.NonEmptyString,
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
  limits: Schema.Struct({ maxSteps: Schema.Number.pipe(Schema.int(), Schema.positive()), approvalTimeoutMs: Schema.Number.pipe(Schema.positive()) }),
});
