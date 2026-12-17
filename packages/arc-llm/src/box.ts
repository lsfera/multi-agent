import {
  ArgsSchema,
  Brain,
  type BrainContext,
  BrainFailed,
  ModelCalls,
  ToolDescriptorSchema,
  UsageSchema
} from "@agent-platform/arc-runtime"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { modelCall, traceRequest, traceResponse } from "./brain"
import { type AgentSpec, type Skill, SkillSchema, type ToolCatalog } from "./spec"

// The contract of the box (docs/box.md), used by the box and by whoever asks it, and the Brain that asks it.

const StepSchema = Schema.Struct({
  tool: Schema.optional(Schema.String),
  args: ArgsSchema,
  note: Schema.optional(Schema.String),
  result: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  error: Schema.optional(Schema.String)
}).check(
  Schema.makeFilter((s) =>
    s.result === undefined && s.error === undefined ? "a step has a result or an error" : undefined
  )
)

export const InvocationSchema = Schema.Struct({
  spec: Schema.Unknown,
  /** How each tool of the spec is described to the model. */
  tools: Schema.Array(ToolDescriptorSchema),
  input: ArgsSchema,
  step: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)),
  history: Schema.Array(StepSchema),
  /** For a lead: who its team is. */
  team: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, description: Schema.String }))),
  /** The run is a member's. */
  assigned: Schema.optional(Schema.Boolean),
  /** For a spec with skills: each of them, with the text. */
  skills: Schema.optional(Schema.Array(SkillSchema)),
  /** The day the run began. It goes among the instructions, so nothing but a date is taken. */
  date: Schema.optional(Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)))
})

const JsonObject = Schema.Record(Schema.String, Schema.Unknown)

/** What the box asked the model, and what came back if anything did: the caller puts it on the run's trace. */
const BoxCallSchema = Schema.Struct({
  request: Schema.Struct({
    provider: Schema.optional(Schema.String),
    model: Schema.String,
    system: Schema.String,
    user: Schema.String,
    tools: Schema.Array(Schema.Struct({ name: Schema.String, description: Schema.String, inputSchema: JsonObject })),
    maxTokens: Schema.Number,
    effort: Schema.optional(Schema.Literals(["low", "medium", "high", "xhigh", "max"]))
  }),
  response: Schema.optional(Schema.Struct({
    call: Schema.optional(Schema.Struct({ name: Schema.String, input: JsonObject })),
    text: Schema.String,
    stop: Schema.Literals(["tool_call", "end", "max_tokens", "refusal"]),
    usage: UsageSchema
  }))
})
export type BoxCall = typeof BoxCallSchema.Type

const AnswerSchema = Schema.Struct({ proposal: Schema.Unknown, call: BoxCallSchema })
const RefusalSchema = Schema.Struct({
  error: Schema.String,
  retryable: Schema.Boolean,
  call: Schema.optional(BoxCallSchema)
})

/** Far above any answer, so a box that went wrong cannot fill the memory of a worker that serves other jobs. */
const MAX_REPLY = 8 * 1024 * 1024

const read = async (response: Response) => {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body ?? []) {
    size += chunk.length
    if (size > MAX_REPLY) throw new Error("the answer is too large")
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

const json = (text: string): unknown => {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** What the box asked, on the trace and for the run record. The time is that of the whole exchange with the box. */
const trace = (call: BoxCall | undefined, started: number) =>
  call === undefined ? Effect.void : traceRequest(call.request).pipe(
    Effect.andThen(call.response === undefined ? Effect.void : traceResponse(call.response)),
    Effect.andThen(Effect.gen(function*() {
      const calls = yield* ModelCalls
      const now = yield* Clock.currentTimeMillis
      yield* calls.add(modelCall(call.request, call.response, "box", now - started))
    }))
  )

/**
 * A Brain that has each step run in a box. The worker still decides and acts; only the prompt, the model call and the
 * reading of the answer happen there. A box that cannot be used fails the step: it is never run here instead.
 */
export const BoxBrain = (
  specs: ReadonlyArray<AgentSpec>,
  catalog: ToolCatalog,
  box: {
    url: URL
    /** Asked of the box for a spec that names no provider, so the box cannot put one of its own in its place. */
    defaultProvider: string
    /** The text of the skills these specs name. */
    skills?: ReadonlyArray<Skill>
    /** What the peers these specs name are. */
    peers?: ReadonlyArray<{ readonly id: string; readonly description: string }>
  }
) => {
  const byId = new Map(specs.map((s) => [s.id, s]))
  const url = `${box.url.href.replace(/\/+$/, "")}/invocations`
  const fatal = (cause: string) => new BrainFailed({ cause, retryable: false })

  return Layer.succeed(
    Brain,
    Brain.of({
      next: (ctx: BrainContext) => {
        const spec = byId.get(ctx.agentId)
        if (!spec) return Effect.fail(fatal(`no spec for agent ${ctx.agentId}`))
        const invocation: typeof InvocationSchema.Type = {
          spec: { ...spec, model: { ...spec.model, provider: spec.model.provider ?? box.defaultProvider } },
          tools: spec.tools.flatMap((t) => catalog[t] ? [catalog[t].descriptor] : []),
          input: ctx.input,
          step: ctx.step,
          history: ctx.history,
          ...(spec.team || spec.peers
            ? {
              team: [
                ...(spec.team ?? []).map((id) => ({ id, description: byId.get(id)?.description ?? "" })),
                ...(spec.peers ?? []).map((id) => ({
                  id,
                  description: box.peers?.find((p) => p.id === id)?.description ?? ""
                }))
              ]
            }
            : {}),
          ...(ctx.assigned ? { assigned: true } : {}),
          ...(ctx.startedAt ? { date: ctx.startedAt.slice(0, 10) } : {}),
          ...(spec.skills
            ? { skills: (box.skills ?? []).filter((s) => spec.skills?.includes(s.id)) }
            : {})
        }
        return Effect.gen(function*() {
          const started = yield* Clock.currentTimeMillis
          const { status, body } = yield* Effect.tryPromise({
            try: async (signal) => {
              const response = await fetch(url, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(invocation),
                // What is sent goes to the configured box and nowhere it points to.
                redirect: "error",
                signal
              })
              return { status: response.status, body: json(await read(response)) }
            },
            catch: (e) =>
              new BrainFailed({
                cause: `cannot use the box: ${e instanceof Error ? e.message : String(e)}`,
                retryable: true
              })
          })
          if (status === 200) {
            const answer = yield* Schema.decodeUnknownEffect(AnswerSchema)(body).pipe(
              Effect.mapError(() => fatal("the box answered with something else than a proposal"))
            )
            yield* trace(answer.call, started)
            return answer.proposal
          }
          const refusal = Schema.decodeUnknownOption(RefusalSchema)(body)
          if (Option.isNone(refusal)) {
            const retryable = status === 408 || status === 429 || status >= 500
            return yield* Effect.fail(new BrainFailed({ cause: `the box returned ${status}`, retryable }))
          }
          const { error, retryable, call } = refusal.value
          yield* trace(call, started)
          return yield* Effect.fail(new BrainFailed({ cause: `the box: ${error.slice(0, 500)}`, retryable }))
        }).pipe(Effect.withSpan("gen_ai.chat", {
          kind: "client",
          attributes: { "gen_ai.operation.name": "chat", "arc.spec_id": spec.id, "arc.runtime": "box" }
        }))
      }
    })
  )
}
