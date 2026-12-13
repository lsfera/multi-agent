import Anthropic from "@anthropic-ai/sdk"
import { Effect, Layer, Redacted } from "effect"
import { ModelFailed, ModelGateway, type ModelGatewayService, type ModelRequest, type ModelResponse } from "./model"

// The Anthropic adapter. The only file that imports the SDK. Messages API, one request per step, tools offered with
// tool_choice auto and parallel calls off: Claude 5.5 models reject forced tool choice, so the prompt asks for one call.
// Thinking is left at the model's default (adaptive; cannot be disabled on Opus 5.5). [Unverified against a live key.]

const retryableStatus = (status: number | undefined) =>
  status === undefined || status === 408 || status === 409 || status === 429 || status >= 500

/** Without a credential the SDK's own configuration applies (ANTHROPIC_API_KEY). */
export const anthropicGateway = (
  client?: Anthropic,
  withKey: (apiKey: string) => Anthropic = (apiKey) => new Anthropic({ apiKey })
): ModelGatewayService => ({
  complete: (req: ModelRequest, credential) => Effect.tryPromise({
    try: async (signal): Promise<ModelResponse> => {
      const scoped = credential ? withKey(Redacted.value(credential.apiKey)) : (client ??= new Anthropic())
      const msg = await scoped.messages.create(
        {
          model: req.model,
          max_tokens: req.maxTokens,
          system: req.system,
          messages: [{ role: "user", content: req.user }],
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.inputSchema as Anthropic.Tool["input_schema"]
          })),
          tool_choice: { type: "auto", disable_parallel_tool_use: true },
          ...(req.effort ? { output_config: { effort: req.effort } } : {})
        },
        { signal }
      )
      const use = msg.content.find((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
      const text = msg.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("")
      return {
        ...(use ? { call: { name: use.name, input: use.input as Record<string, unknown> } } : {}),
        text,
        stop: msg.stop_reason === "tool_use"
          ? "tool_call"
          : msg.stop_reason === "max_tokens"
          ? "max_tokens"
          : msg.stop_reason === "refusal"
          ? "refusal"
          : "end",
        usage: { inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens }
      }
    },
    catch: (cause) =>
      new ModelFailed({
        cause: cause instanceof Error ? cause.message : String(cause),
        retryable: cause instanceof Anthropic.APIError ? retryableStatus(cause.status) : true
      })
  })
})

export const AnthropicGatewayLive = Layer.sync(ModelGateway, () => anthropicGateway())
