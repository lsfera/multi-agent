import {
  Brain,
  type BrainContext,
  BrainFailed,
  canonicalHash,
  captureContent,
  type ToolDescriptor
} from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { type Credential, ModelGateway, requestKey } from "./model"
import { buildRequest, wireName } from "./prompt"
import { type AgentSpec, FINISH_TOOL, NOTE_PARAM, type ToolCatalog, validateOutput } from "./spec"

const MAX_NOTE_CHARS = 500

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"

/**
 * A Brain that asks a model. It proposes; the runtime decides: the workflow rejects unknown tools, the policy gate and
 * Cedar decide allow, deny or approval, and arguments are checked against the descriptor before anything runs.
 * An unusable answer (no tool call, invalid output) is returned as `invalid`, so the workflow can show the model what
 * was wrong instead of repeating the same request. A refusal or a cut-off answer is non-retryable and parks the run.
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

          // One span per model call, with hashes of what was asked and answered, and the content itself unless that is off.
          // The credential is not part of the request, so it cannot end up here.
          const message = (role: string, content: string) => [{ role, parts: [{ type: "text", content }] }]
          const res = yield* captureContent({
            "gen_ai.system_instructions": request.system,
            "gen_ai.input.messages": message("user", request.user),
            "gen_ai.tool.definitions": request.tools
          }).pipe(
            Effect.andThen(gateway.complete(request, credential)),
            Effect.tap((r) =>
              captureContent({ "gen_ai.output.messages": { role: "assistant", text: r.text, call: r.call } })
            ),
            Effect.tap((r) =>
              Effect.annotateCurrentSpan({
                "gen_ai.usage.input_tokens": r.usage.inputTokens,
                "gen_ai.usage.output_tokens": r.usage.outputTokens,
                "gen_ai.response.finish_reason": r.stop,
                "arc.model.response_hash": canonicalHash(r)
              })
            ),
            Effect.withSpan("gen_ai.chat", {
              kind: "client",
              attributes: {
                "gen_ai.operation.name": "chat",
                "gen_ai.request.model": request.model,
                "gen_ai.provider.name": request.provider ?? "default",
                "arc.model.request_hash": requestKey(request),
                "arc.spec_id": spec.id
              }
            }),
            Effect.mapError((e) =>
              new BrainFailed({ cause: `model call failed: ${String(e.cause)}`, retryable: e.retryable })
            )
          )
          const usage = res.usage
          if (res.stop === "refusal") return yield* Effect.fail(fatal("model refused"))
          if (res.stop === "max_tokens") return yield* Effect.fail(fatal("model hit max_tokens before choosing a tool"))
          const { [NOTE_PARAM]: written, ...input } = res.call?.input ?? {}
          // Text the model sends next to a call is its reasoning too: use it when it wrote no note.
          const text = (typeof written === "string" && written.trim() ? written : res.text).trim()
          const note = text ? { note: text.slice(0, MAX_NOTE_CHARS) } : {}
          const invalid = (problem: string, tool?: string) => ({
            type: "invalid",
            problem,
            ...(tool ? { tool } : {}),
            ...note,
            usage
          })
          if (!res.call) return invalid("you did not call a tool: call exactly one")

          if (res.call.name === FINISH_TOOL) {
            const problem = validateOutput(spec, input)
            if (problem) return invalid(`invalid result: ${problem}`, FINISH_TOOL)
            return { type: "finish", output: input, ...note, usage }
          }
          // Map the wire name back. A name outside the spec stays as it is: the workflow denies unknown tools.
          const tool = descriptors.find((d) => wireName(d.name) === res.call!.name)?.name ?? res.call.name
          if (!Object.values(input).every(isScalar)) {
            return invalid("arguments must be strings, numbers or booleans", tool)
          }
          return { type: "tool", tool, args: input, ...note, usage }
        })
      })
    })
  )
