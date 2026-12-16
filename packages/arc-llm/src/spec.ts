import type { AgentDeclaration, ToolDescriptor, ToolImpl } from "@agent-platform/arc-runtime"
import { ASK_TOOL, canonicalHash, DELEGATE_TOOL, MAX_TASKS } from "@agent-platform/arc-runtime"
import { Data, Effect, Schema } from "effect"

// An agent spec is data: what the agent is for, which catalog tools it may use, what it must return, and its budgets.
// It carries no code and no policy attributes. Tool attributes (side effect, classification, capability, idempotency)
// come from the catalog entry, so a spec cannot make a write tool look like a read.

export const FINISH_TOOL = "finish_run"
/** Added to every tool a model sees: why it made the call. Removed again before the arguments are used. */
export const NOTE_PARAM = "note_to_self"
const DEFAULT_MAX_REPAIRS = 2

const Positive = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))

export const OutputFieldSchema = Schema.Struct({
  type: Schema.Literals(["string", "number", "boolean"]),
  description: Schema.String,
  enum: Schema.optional(Schema.Array(Schema.String)),
  required: Schema.optional(Schema.Boolean)
})

export const AgentSpecSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: Schema.NonEmptyString,
  /** It talks with a person: it is offered `ask_user`, and a run waits for the answer. */
  conversation: Schema.optional(Schema.Boolean),
  /** The operator's instructions: goal, how to work, when to stop. Written by the tenant admin, not by the model. */
  instructions: Schema.NonEmptyString,
  /** Names from the tool catalog. The agent can call these and nothing else. */
  tools: Schema.Array(Schema.NonEmptyString),
  /** The ids of the agents this one may hand tasks to. Set: it is a lead. */
  team: Schema.optional(
    Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TASKS))
  ),
  /** What `finish_run` must contain. Validated before the run succeeds. */
  output: Schema.Record(Schema.String, OutputFieldSchema),
  limits: Schema.Struct({
    maxSteps: Positive,
    approvalTimeoutMs: Positive,
    /** How long a conversation waits for the person's answer. */
    inputTimeoutMs: Schema.optional(Positive),
    maxTotalTokens: Schema.optional(Positive),
    maxRepairs: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
  }),
  model: Schema.Struct({
    /** Which registered gateway serves this model (for example "anthropic"). Omit to use the deployment's default provider. */
    provider: Schema.optional(Schema.NonEmptyString),
    id: Schema.NonEmptyString,
    maxTokens: Schema.optional(Positive),
    effort: Schema.optional(Schema.Literals(["low", "medium", "high", "xhigh", "max"]))
  })
})
export type AgentSpec = typeof AgentSpecSchema.Type
export type OutputField = typeof OutputFieldSchema.Type

/** The dependencies a spec draws from: each entry is a connector (descriptor plus implementation). */
export type ToolCatalog = Readonly<Record<string, { descriptor: ToolDescriptor; impl: ToolImpl }>>

export class InvalidSpec extends Data.TaggedError("InvalidSpec")<{ readonly spec: string; readonly reason: string }> {}

export const decodeSpec = (raw: unknown) =>
  Schema.decodeUnknownEffect(AgentSpecSchema)(raw).pipe(
    Effect.mapError((e) => new InvalidSpec({ spec: "?", reason: e.message }))
  )

/** Identity of a spec: same content, same hash, whatever the key order. Compiled into the declaration and reported on each run. */
export const specHash = (spec: AgentSpec): string => canonicalHash(spec)

const NAME = /^[A-Za-z0-9_.-]{1,60}$/

/**
 * What is wrong with a spec against the tools on offer, if anything. `paramsOf` gives a tool's parameter names, or
 * nothing when there is no such tool.
 */
export const specProblem = (
  spec: AgentSpec,
  paramsOf: (tool: string) => readonly string[] | undefined
): string | undefined => {
  const seen = new Set<string>()
  for (const name of spec.tools) {
    if (name === FINISH_TOOL || name === ASK_TOOL || name === DELEGATE_TOOL) return `${name} is reserved`
    if (!NAME.test(name)) return `tool name ${name} is not usable by a model`
    const params = paramsOf(name)
    if (!params) return `tool ${name} is not in the catalog`
    if (seen.has(name)) return `tool ${name} listed twice`
    if (params.includes(NOTE_PARAM)) return `tool ${name} uses the reserved ${NOTE_PARAM}`
    seen.add(name)
  }
  if (spec.team?.includes(spec.id)) return "an agent cannot be in its own team"
  if (new Set(spec.team).size !== (spec.team?.length ?? 0)) return "a team member is listed twice"
  for (const [field, f] of Object.entries(spec.output)) {
    if (!NAME.test(field)) return `output field ${field} has an unusable name`
    if (field === NOTE_PARAM) return `output field ${NOTE_PARAM} is reserved`
    if (f.enum && f.type !== "string") return `output field ${field}: enum needs type string`
  }
  return undefined
}

/** Resolves a spec against the catalog. Fails with a typed error on anything the spec cannot be trusted with. */
export const compileSpec = (
  spec: AgentSpec,
  catalog: ToolCatalog
): Effect.Effect<{ declaration: AgentDeclaration; impls: Record<string, ToolImpl> }, InvalidSpec> =>
  Effect.gen(function*() {
    const entryOf = (name: string) => Object.hasOwn(catalog, name) ? catalog[name] : undefined
    const problem = specProblem(spec, (name) => {
      const entry = entryOf(name)
      return entry ? Object.keys(entry.descriptor.parameters) : undefined
    })
    if (problem) return yield* Effect.fail(new InvalidSpec({ spec: spec.id, reason: problem }))
    const tools: ToolDescriptor[] = []
    const impls: Record<string, ToolImpl> = {}
    for (const name of spec.tools) {
      const entry = entryOf(name)
      if (!entry) {
        return yield* Effect.fail(new InvalidSpec({ spec: spec.id, reason: `tool ${name} is not in the catalog` }))
      }
      tools.push(entry.descriptor)
      impls[name] = entry.impl
    }
    const declaration: AgentDeclaration = {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      riskTier: spec.riskTier,
      ...(spec.conversation ? { conversation: true } : {}),
      ...(spec.team ? { team: spec.team } : {}),
      specHash: specHash(spec),
      tools,
      limits: { ...spec.limits, maxRepairs: spec.limits.maxRepairs ?? DEFAULT_MAX_REPAIRS }
    }
    return { declaration, impls }
  })

/** Checks `finish_run` input against the spec's output fields: no missing, mistyped, out-of-set or extra field. */
export const validateOutput = (spec: AgentSpec, output: Record<string, unknown>): string | undefined => {
  for (const [name, f] of Object.entries(spec.output)) {
    const v = output[name]
    if (v === undefined) {
      if (f.required !== false) return `${name} is required`
      continue
    }
    if (typeof v !== f.type || (typeof v === "number" && !Number.isFinite(v))) return `${name} must be a ${f.type}`
    if (f.enum && !f.enum.includes(String(v))) return `${name} must be one of the allowed values`
  }
  for (const name of Object.keys(output)) if (!(name in spec.output)) return `${name} is not an output field`
  return undefined
}
