import { Brain, type BrainContext, BrainFailed, type ToolDescriptor } from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { type Credential, ModelGateway } from "./model"
import { buildRequest, wireName } from "./prompt"
import { type AgentSpec, FINISH_TOOL, type ToolCatalog, validateOutput } from "./spec"

/**
 * A Brain that asks a model. It proposes; the runtime decides: the workflow rejects unknown tools, the policy gate and
 * Cedar decide allow, deny or approval, and arguments are checked against the descriptor before anything runs.
 * Failures that retrying cannot fix (a refusal, no tool call, invalid output) are marked non-retryable so a run
 * parks instead of paying for the same bad answer three times.
 */
export const LlmBrain = (
  specs: ReadonlyArray<AgentSpec>,
  catalog: ToolCatalog,
  options: {
    /**
     * The key for one call, chosen by tenant and job. When given, it must answer: a failure stops the step, there is no
     * fallback to another key. Without it the gateway uses its own configuration.
     */
    credential?: (
      scope: { tenant: string; jobId?: string | undefined; provider?: string | undefined }
    ) => Effect.Effect<Credential, BrainFailed>
  } = {}
) =>
  Layer.effect(
    Brain,
    Effect.gen(function*() {
      const gateway = yield* ModelGateway
      const byId = new Map(specs.map((s) => [s.id, s]))
      const fatal = (cause: string) => new BrainFailed({ cause, retryable: false })

      return Brain.of({
        next: (ctx: BrainContext) => Effect.gen(function*() {
          const spec = byId.get(ctx.agentId)
          if (!spec) return yield* Effect.fail(fatal(`no spec for agent ${ctx.agentId}`))
          const descriptors = spec.tools.map((t) => catalog[t]?.descriptor).filter((d): d is ToolDescriptor =>
            d !== undefined
          )
          const request = buildRequest({ spec, descriptors, input: ctx.input, step: ctx.step, history: ctx.history })

          let credential: Credential | undefined
          if (options.credential) {
            if (!ctx.tenant) return yield* Effect.fail(fatal("no tenant to choose a key for"))
            credential = yield* options.credential({
              tenant: ctx.tenant,
              jobId: ctx.jobId,
              provider: spec.model.provider
            })
          }

          const res = yield* gateway.complete(request, credential).pipe(
            Effect.mapError((e) =>
              new BrainFailed({ cause: `model call failed: ${String(e.cause)}`, retryable: e.retryable })
            )
          )
          const usage = res.usage
          if (res.stop === "refusal") return yield* Effect.fail(fatal("model refused"))
          if (res.stop === "max_tokens") return yield* Effect.fail(fatal("model hit max_tokens before choosing a tool"))
          if (!res.call) return yield* Effect.fail(fatal("model chose no tool"))

          if (res.call.name === FINISH_TOOL) {
            const problem = validateOutput(spec, res.call.input)
            if (problem) return yield* Effect.fail(fatal(`invalid result: ${problem}`))
            return { type: "finish", output: res.call.input, usage }
          }
          // Map the wire name back. A name outside the spec stays as it is: the workflow denies unknown tools.
          const tool = descriptors.find((d) => wireName(d.name) === res.call!.name)?.name ?? res.call.name
          return { type: "tool", tool, args: res.call.input, usage }
        })
      })
    })
  )
