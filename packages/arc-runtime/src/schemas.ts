import { Schema } from "effect";

// Effect Schema is the single source of truth for the runtime's data shapes: the types in types.ts are derived
// from these (`typeof X.Type`), so a declaration, a proposal and a run input cannot drift from their validators.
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

export const SideEffectSchema = Schema.Literals(["none", "read", "write"]);
export const ClassificationSchema = Schema.Literals(["public", "internal", "confidential", "restricted"]);
/** One declared argument of a tool. Required unless `required: false`. */
export const ParamSpecSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  required: Schema.optional(Schema.Boolean),
});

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
  /** Argument names shown to approvers and reported on the run (ids and amounts only, never free text). */
  summaryFields: Schema.optional(Schema.Array(Schema.String)),
  /** Argument holding the amount (money, quantity) that policy rules and approvals look at. */
  amountField: Schema.optional(Schema.String),
});

export const AgentDeclarationSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: Schema.NonEmptyString,
  tools: Schema.Array(ToolDescriptorSchema),
  /** Defaults to the capabilities of all declared tools. Declare fewer to enforce least privilege. */
  capabilities: Schema.optional(Schema.Array(Schema.String)),
  limits: Schema.Struct({ maxSteps: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)), approvalTimeoutMs: Positive }),
});
