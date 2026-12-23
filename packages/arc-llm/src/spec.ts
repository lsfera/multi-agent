import type { AgentDeclaration, ToolCatalog, ToolDescriptor, ToolImpl } from "@agent-platform/arc-runtime"
import { ASK_TOOL, canonicalHash, DELEGATE_TOOL, MAX_TASKS, READ_SKILL_TOOL } from "@agent-platform/arc-runtime"
import { RiskTierSchema } from "@agent-platform/contracts"
import { Data, Effect, Schema } from "effect"

export const MAX_SKILLS = 10
/**
 * Each step is given what the steps before it read, up to 32 KB each, and Temporal takes no more than 2 MB in one call
 * and 50 MB in a run: a run past either would hang, not fail.
 */
const MAX_STEPS = 40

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

/** A skill as a model is given it: what it is for, and the text it follows once it has read it. */
export const SkillSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  description: Schema.NonEmptyString,
  text: Schema.NonEmptyString
})
export type Skill = typeof SkillSchema.Type

export const AgentSpecSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
  description: Schema.String,
  riskTier: RiskTierSchema,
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
  /** Agents elsewhere it may ask (peer-catalog/<id>), with its team in one list: ${MAX_TASKS} in all. */
  peers: Schema.optional(
    Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TASKS))
  ),
  /** Skills it may read (skills/<id>). A skill gives instructions only: no tool and no permission. */
  skills: Schema.optional(
    Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_SKILLS))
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

/** `read_skill` for an agent with these skills: a read, so it is checked and recorded as any other. */
export const skillReader = (skills: readonly string[]): ToolDescriptor => ({
  name: READ_SKILL_TOOL,
  description: "Read one of your skills before doing what it covers.",
  sideEffect: "read",
  classification: "public",
  capability: "skills.read",
  parameters: { id: { type: "string", enum: [...skills], description: "Which skill" } },
  summaryFields: ["id"]
})

/** The dependencies a spec draws from: each entry is a connector (descriptor plus implementation). */
export type { ToolCatalog } from "@agent-platform/arc-runtime"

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
    if ([FINISH_TOOL, ASK_TOOL, DELEGATE_TOOL, READ_SKILL_TOOL].includes(name)) return `${name} is reserved`
    if (!NAME.test(name)) return `tool name ${name} is not usable by a model`
    const params = paramsOf(name)
    if (!params) return `tool ${name} is not in the catalog`
    if (seen.has(name)) return `tool ${name} listed twice`
    if (params.includes(NOTE_PARAM)) return `tool ${name} uses the reserved ${NOTE_PARAM}`
    seen.add(name)
  }
  if (new Set(spec.skills).size !== (spec.skills?.length ?? 0)) return "a skill is listed twice"
  if (spec.team?.includes(spec.id)) return "an agent cannot be in its own team"
  if (new Set(spec.team).size !== (spec.team?.length ?? 0)) return "a team member is listed twice"
  if (new Set(spec.peers).size !== (spec.peers?.length ?? 0)) return "a peer is listed twice"
  if (spec.peers?.some((p) => spec.team?.includes(p))) return "a peer has the name of a team member"
  if ((spec.team?.length ?? 0) + (spec.peers?.length ?? 0) > MAX_TASKS) {
    return `no more than ${MAX_TASKS} team members and peers together`
  }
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
    // Checked here and not in specProblem: an agent made in the console is held to a lower number, and told only that.
    if (spec.limits.maxSteps > MAX_STEPS) {
      return yield* Effect.fail(new InvalidSpec({ spec: spec.id, reason: `no more than ${MAX_STEPS} steps` }))
    }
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
    if (spec.skills) {
      tools.push(skillReader(spec.skills))
      // The result only says which: the text comes from the reviewed copy, in the instructions (prompt.ts).
      impls[READ_SKILL_TOOL] = (args) => Effect.succeed({ loaded: String(args.id) })
    }
    const declaration: AgentDeclaration = {
      id: spec.id,
      name: spec.name,
      description: spec.description,
      riskTier: spec.riskTier,
      ...(spec.conversation ? { conversation: true } : {}),
      ...(spec.team ? { team: spec.team } : {}),
      ...(spec.peers ? { peers: spec.peers } : {}),
      ...(spec.skills ? { skills: spec.skills } : {}),
      specHash: specHash(spec),
      tools,
      limits: { ...spec.limits, maxRepairs: spec.limits.maxRepairs ?? DEFAULT_MAX_REPAIRS }
    }
    return { declaration, impls }
  })

/** Checks `finish_run` input against the spec's output fields: no missing, mistyped, out-of-set or extra field. */
export const validateOutput = (spec: AgentSpec, output: Record<string, unknown>): string | undefined => {
  for (const [name, f] of Object.entries(spec.output)) {
    const v = Object.hasOwn(output, name) ? output[name] : undefined
    if (v === undefined) {
      if (f.required !== false) return `${name} is required`
      continue
    }
    if (typeof v !== f.type || (typeof v === "number" && !Number.isFinite(v))) return `${name} must be a ${f.type}`
    if (f.enum && !f.enum.includes(String(v))) return `${name} must be one of the allowed values`
  }
  for (const name of Object.keys(output)) if (!Object.hasOwn(spec.output, name)) return `${name} is not an output field`
  return undefined
}
