import { Effect, Redacted, Schema } from "effect"
import { ModelFailed, type ModelGatewayService, type ModelRequest, type ModelResponse } from "./model"

// Adapter for any OpenAI-compatible chat completions endpoint: OpenAI, Azure OpenAI (deployment URL), vLLM, Ollama
// (`http://localhost:11434/v1`), LiteLLM and similar gateways. Plain fetch, no SDK. Compatibility is partial across servers:
// parallel tool calls cannot be switched off everywhere, so the first tool call wins; `effort` is ignored.
// CI tests it against a local mock of the wire format; of real servers it has been run against Ollama only.

export interface OpenAICompatConfig {
  /** For example https://api.openai.com/v1 or http://localhost:11434/v1 (no trailing /chat/completions). */
  baseUrl: string
  /** Sent as a bearer token when set. Local servers usually need none. */
  apiKey?: string
  /** Extra headers, for example `api-key` for Azure OpenAI. */
  headers?: Record<string, string>
  fetch?: typeof fetch
}

const ResponseSchema = Schema.Struct({
  choices: Schema.Array(Schema.Struct({
    finish_reason: Schema.NullOr(Schema.String),
    message: Schema.Struct({
      content: Schema.optional(Schema.NullOr(Schema.String)),
      tool_calls: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({
        function: Schema.Struct({ name: Schema.String, arguments: Schema.String })
      }))))
    })
  })).check(Schema.isMinLength(1)),
  usage: Schema.optional(Schema.Struct({ prompt_tokens: Schema.Number, completion_tokens: Schema.Number }))
})

const retryable = (status: number) => status === 408 || status === 409 || status === 429 || status >= 500
const fail = (cause: string, isRetryable: boolean) => new ModelFailed({ cause, retryable: isRetryable })

export const openAICompatGateway = (cfg: OpenAICompatConfig): ModelGatewayService => {
  const doFetch = cfg.fetch ?? fetch
  const url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`
  return {
    complete: (req: ModelRequest, credential) => Effect.gen(function*() {
      const apiKey = credential ? Redacted.value(credential.apiKey) : cfg.apiKey
      const res = yield* Effect.tryPromise({
        try: (signal) => doFetch(url, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
            ...cfg.headers
          },
          body: JSON.stringify({
            model: req.model,
            max_tokens: req.maxTokens,
            messages: [{ role: "system", content: req.system }, { role: "user", content: req.user }],
            tools: req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.inputSchema }
            })),
            tool_choice: "auto"
          })
        }),
        catch: (e) => fail(`network error: ${e instanceof Error ? e.message : String(e)}`, true)
      })
      if (!res.ok) return yield* Effect.fail(fail(`model endpoint returned ${res.status}`, retryable(res.status)))
      const json = yield* Effect.tryPromise({
        try: () => res.json() as Promise<unknown>,
        catch: () => fail("model endpoint returned invalid JSON", true)
      })
      const body = yield* Schema.decodeUnknownEffect(ResponseSchema)(json).pipe(
        Effect.mapError((e) => fail(`unexpected response shape: ${e.message}`, false))
      )
      const choice = body.choices[0]
      if (!choice) return yield* Effect.fail(fail("model endpoint returned no choices", false))
      const first = choice.message.tool_calls?.[0]
      let call: ModelResponse["call"]
      if (first) {
        const input = yield* Effect.try({
          try: () => JSON.parse(first.function.arguments) as unknown,
          catch: () => fail("tool call arguments are not valid JSON", false)
        })
        if (input === null || typeof input !== "object" || Array.isArray(input)) {
          return yield* Effect.fail(fail("tool call arguments are not an object", false))
        }
        call = { name: first.function.name, input: input as Record<string, unknown> }
      }
      const stop: ModelResponse["stop"] = call ?
        "tool_call"
        : choice.finish_reason === "length" ?
        "max_tokens"
        : choice.finish_reason === "content_filter"
        ? "refusal"
        : "end"
      return {
        ...(call ? { call } : {}),
        text: choice.message.content ?? "",
        stop,
        usage: { inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0 }
      } satisfies ModelResponse
    })
  }
}
