import {
  ASK_TOOL,
  Brain,
  type BrainContext,
  BrainFailed,
  canonicalHash,
  captureContent,
  cutAt,
  DELEGATE_TOOL,
  MAX_TASKS,
  type ModelCall,
  ModelCalls,
  type ToolDescriptor
} from "@agent-platform/arc-runtime"
import { Clock, Effect, Layer, Option, Schema } from "effect"
import { type Credential, ModelGateway, type ModelRequest, type ModelResponse, requestKey } from "./model"
import { buildRequest, type Member, wireName } from "./prompt"
import {
  type AgentSpec,
  FINISH_TOOL,
  NOTE_PARAM,
  type Skill,
  skillReader,
  type ToolCatalog,
  validateOutput
} from "./spec"

const MAX_NOTE_CHARS = 500

const isScalar = (v: unknown): v is string | number | boolean =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"

const TasksSchema = Schema.Array(Schema.Struct({ agent: Schema.NonEmptyString, task: Schema.NonEmptyString }))
  .check(Schema.isMinLength(1), Schema.isMaxLength(MAX_TASKS))

/** The tasks of a delegation, or nothing. Some models write the list as a JSON string: read it. */
const tasksOf = (written: unknown, team: readonly string[]) => {
  let value = written
  if (typeof value === "string") {
    try {
      value = JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return Schema.decodeUnknownOption(TasksSchema)(value).pipe(
    Option.filter((tasks) => tasks.every((t) => team.includes(t.agent))),
    Option.getOrUndefined
  )
}

/** A request and its answer as the run record keeps them. */
export const modelCall = (
  request: ModelRequest,
  response: ModelResponse | undefined,
  ranIn: "worker" | "box",
  durationMs: number
) =>
  ({
    ...(request.provider ? { provider: request.provider } : {}),
    model: request.model,
    system: request.system,
    user: request.user,
    tools: request.tools,
    ...(response
      ? {
        response: {
          ...(response.call ? { call: response.call } : {}),
          text: response.text,
          stop: response.stop,
          usage: response.usage
        }
      }
      : {}),
    ranIn,
    durationMs
  }) satisfies ModelCall

/** What was asked of a model, on the current span: what identifies the request, and its content unless that is off. */
export const traceRequest = (request: ModelRequest) =>
  Effect.annotateCurrentSpan({
    "gen_ai.request.model": request.model,
    "gen_ai.provider.name": request.provider ?? "default",
    "arc.model.request_hash": requestKey(request)
  }).pipe(Effect.andThen(captureContent({
    "gen_ai.system_instructions": request.system,
    "gen_ai.input.messages": [{ role: "user", parts: [{ type: "text", content: request.user }] }],
    "gen_ai.tool.definitions": request.tools
  })))

/** What the model answered, on the current span. */
export const traceResponse = (r: ModelResponse) =>
  captureContent({ "gen_ai.output.messages": { role: "assistant", text: r.text, call: r.call } }).pipe(
    Effect.andThen(Effect.annotateCurrentSpan({
      "gen_ai.usage.input_tokens": r.usage.inputTokens,
      "gen_ai.usage.output_tokens": r.usage.outputTokens,
      "gen_ai.response.finish_reason": r.stop,
      "arc.model.response_hash": canonicalHash(r)
    }))
  )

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
    /** Who the members of a team are, when `specs` does not hold them (the box is given one spec and this). */
    members?: ReadonlyArray<Member>
    /** What the peers these specs name are. */
    peers?: ReadonlyArray<Member>
    /** The text of the skills these specs name. */
    skills?: ReadonlyArray<Skill>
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
          // Its team and its peers are one list to the model: who it may hand a task to.
          let team: Member[] | undefined
          const others = [...spec.team ?? [], ...spec.peers ?? []]
          if (others.length > 0) {
            team = []
            for (const id of others) {
              const member = spec.peers?.includes(id)
                ? (options.peers ?? options.members)?.find((m) => m.id === id)
                : options.members?.find((m) => m.id === id) ?? byId.get(id)
              // A lead that does not know a member would be told less than it has.
              if (!member) return yield* Effect.fail(fatal(`no spec for team member ${id}`))
              team.push({ id, description: member.description })
            }
          }
          const skills: Skill[] = []
          for (const id of spec.skills ?? []) {
            const skill = options.skills?.find((s) => s.id === id)
            // An agent without one of its skills would be told less than it was admitted with.
            if (!skill) return yield* Effect.fail(fatal(`no skill ${id}`))
            skills.push(skill)
          }
          const request = buildRequest({
            skills,
            date: ctx.startedAt?.slice(0, 10),
            spec,
            descriptors,
            input: ctx.input,
            step: ctx.step,
            history: ctx.history,
            team,
            assigned: ctx.assigned
          })

          let credential: Credential | undefined
          if (options.credential) {
            if (!ctx.tenant) return yield* Effect.fail(fatal("no tenant to choose a key for"))
            credential = yield* options.credential({
              tenant: ctx.tenant,
              jobId: ctx.jobId,
              provider: spec.model.provider
            })
          }

          // For the run record: what was asked, and what came back if anything did.
          const calls = yield* ModelCalls
          const started = yield* Clock.currentTimeMillis
          const report = (response?: ModelResponse) =>
            Effect.flatMap(
              Clock.currentTimeMillis,
              (now) => calls.add(modelCall(request, response, "worker", now - started))
            )

          // One span per model call. The credential is not part of the request, so it cannot end up there.
          const res = yield* traceRequest(request).pipe(
            Effect.andThen(gateway.complete(request, credential)),
            Effect.tap(traceResponse),
            Effect.withSpan("gen_ai.chat", {
              kind: "client",
              attributes: { "gen_ai.operation.name": "chat", "arc.spec_id": spec.id }
            }),
            Effect.tapError(() => report()),
            Effect.mapError((e) =>
              new BrainFailed({ cause: `model call failed: ${String(e.cause)}`, retryable: e.retryable })
            )
          )
          yield* report(res)
          const usage = res.usage
          if (res.stop === "refusal") return yield* Effect.fail(fatal("model refused"))
          if (res.stop === "max_tokens") return yield* Effect.fail(fatal("model hit max_tokens before choosing a tool"))
          const { [NOTE_PARAM]: written, ...input } = res.call?.input ?? {}
          // Text the model sends next to a call is its reasoning too: use it when it wrote no note.
          const text = (typeof written === "string" && written.trim() ? written : res.text).trim()
          const note = text ? { note: cutAt(text, MAX_NOTE_CHARS) } : {}
          const invalid = (problem: string, tool?: string) => ({
            type: "invalid",
            problem,
            ...(tool ? { tool } : {}),
            ...note,
            usage
          })
          const ask = (message: unknown) =>
            typeof message === "string" && message.trim()
              ? { type: "ask", message: message.trim(), ...note, usage }
              : invalid(`${ASK_TOOL} needs a message`, ASK_TOOL)
          if (!res.call) {
            // In a conversation, plain text is something said to the person. Nothing runs because of it.
            if (spec.conversation && res.stop === "end" && res.text.trim()) {
              return { type: "ask", message: res.text.trim(), usage }
            }
            return invalid("you did not call a tool: call exactly one")
          }
          if (spec.conversation && res.call.name === ASK_TOOL) return ask(input.message)
          if (team && res.call.name === DELEGATE_TOOL) {
            const tasks = tasksOf(input.tasks, team.map((m) => m.id))
            return tasks
              ? { type: "delegate", tasks, ...note, usage }
              : invalid(
                `${DELEGATE_TOOL} needs 1 to ${MAX_TASKS} tasks, each with a member of your team`,
                DELEGATE_TOOL
              )
          }

          if (res.call.name === FINISH_TOOL) {
            const problem = validateOutput(spec, input)
            if (problem) return invalid(`invalid result: ${problem}`, FINISH_TOOL)
            return { type: "finish", output: input, ...note, usage }
          }
          // Map the wire name back. A name outside the spec stays as it is: the workflow denies unknown tools.
          const wire = res.call.name
          const offered = spec.skills ? [...descriptors, skillReader(spec.skills)] : descriptors
          const tool = offered.find((d) => wireName(d.name) === wire)?.name ?? wire
          if (!Object.values(input).every(isScalar)) {
            return invalid("arguments must be strings, numbers or booleans", tool)
          }
          return { type: "tool", tool, args: input, ...note, usage }
        })
      })
    })
  )
