import { decodeSpec, LlmBrain, specProblem, type ToolCatalog } from "@agent-platform/arc-llm"
import { ArgsSchema, Brain, ToolDescriptorSchema, ToolFailed } from "@agent-platform/arc-runtime"
import { Data, Effect, Schema } from "effect"

// One step of one agent: everything it needs arrives in the request and nothing is kept. It proposes; whoever asked
// decides and acts, so the box holds no tools, no policy and no credentials for them.

const StepSchema = Schema.Struct({
  tool: Schema.optional(Schema.String),
  args: ArgsSchema,
  note: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optional(Schema.String)
})

const InvocationSchema = Schema.Struct({
  spec: Schema.Unknown,
  /** How each tool of the spec is described to the model. */
  tools: Schema.Array(ToolDescriptorSchema),
  input: ArgsSchema,
  step: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  history: Schema.Array(StepSchema)
})

class BadInvocation extends Data.TaggedError("BadInvocation")<{ readonly reason: string }> {}

export interface Reply {
  status: number
  body: unknown
}

const propose = (raw: unknown) =>
  Effect.gen(function*() {
    const asked = yield* Schema.decodeUnknownEffect(InvocationSchema)(raw).pipe(
      Effect.mapError((e) => new BadInvocation({ reason: e.message }))
    )
    const spec = yield* decodeSpec(asked.spec).pipe(
      Effect.mapError((e) => new BadInvocation({ reason: e.reason }))
    )
    const catalog: ToolCatalog = Object.fromEntries(
      asked.tools.map((descriptor) => [descriptor.name, {
        descriptor,
        impl: () => Effect.fail(new ToolFailed({ tool: descriptor.name, cause: "the box calls no tools" }))
      }])
    )
    // A tool without its description would silently offer the model less than the agent has.
    const problem = specProblem(spec, (name) => {
      const found = catalog[name]?.descriptor
      return found && Object.keys(found.parameters)
    })
    if (problem) return yield* Effect.fail(new BadInvocation({ reason: problem }))
    return yield* Effect.gen(function*() {
      const brain = yield* Brain
      return yield* brain.next({
        agentId: spec.id,
        input: asked.input,
        step: asked.step,
        history: [...asked.history]
      })
    }).pipe(Effect.provide(LlmBrain([spec], catalog)))
  })

export const reply = (raw: unknown) =>
  propose(raw).pipe(
    Effect.map((body): Reply => ({ status: 200, body })),
    Effect.catchTags({
      BadInvocation: (e) => Effect.succeed<Reply>({ status: 400, body: { error: e.reason, retryable: false } }),
      BrainFailed: (e) =>
        Effect.succeed<Reply>({
          status: e.retryable === false ? 422 : 503,
          body: { error: String(e.cause), retryable: e.retryable !== false }
        })
    })
  )
