import {
  type BoxCall,
  decodeSpec,
  InvocationSchema,
  LlmBrain,
  ModelGateway,
  type ModelGatewayService,
  specProblem,
  type ToolCatalog
} from "@agent-platform/arc-llm"
import { Brain, ToolFailed } from "@agent-platform/arc-runtime"
import { Data, Effect, Layer, Schema } from "effect"

// One step of one agent: everything it needs arrives in the request and nothing is kept. It proposes; whoever asked
// decides and acts, so the box holds no tools, no policy and no credentials for them.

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
    // What is asked of the model and what comes back go with the answer, for the caller's trace.
    const gateway = yield* ModelGateway
    let call: BoxCall | undefined
    const recorded: ModelGatewayService = {
      complete: (request, credential) =>
        Effect.suspend(() => {
          call = { request }
          return gateway.complete(request, credential)
        }).pipe(Effect.tap((response) =>
          Effect.sync(() => {
            call = { request: call!.request, response }
          })
        ))
    }
    return yield* Effect.gen(function*() {
      const brain = yield* Brain
      return yield* brain.next({
        agentId: spec.id,
        input: asked.input,
        step: asked.step,
        history: [...asked.history],
        assigned: asked.assigned,
        startedAt: asked.date
      })
    }).pipe(
      Effect.provide(
        LlmBrain([spec], catalog, { members: asked.team ?? [], skills: asked.skills ?? [] }).pipe(
          Layer.provide(Layer.succeed(ModelGateway, recorded))
        )
      ),
      Effect.map((proposal): Reply => ({ status: 200, body: { proposal, call } })),
      Effect.catchTag("BrainFailed", (e) =>
        Effect.succeed<Reply>({
          status: e.retryable === false ? 422 : 503,
          body: { error: String(e.cause), retryable: e.retryable !== false, call }
        }))
    )
  })

export const reply = (raw: unknown) =>
  propose(raw).pipe(
    Effect.catchTag(
      "BadInvocation",
      (e) => Effect.succeed<Reply>({ status: 400, body: { error: e.reason, retryable: false } })
    )
  )
