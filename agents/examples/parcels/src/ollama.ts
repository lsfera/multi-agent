import { openAICompatGateway } from "@agent-platform/arc-llm"
import { Config, Effect } from "effect"

/** A local Ollama server, through its OpenAI-compatible endpoint. OLLAMA_MODEL picks the model; it must support tools. */
export const ollama = Effect.gen(function*() {
  const url = yield* Config.String("OLLAMA_URL").pipe(Config.withDefault("http://host.docker.internal:11434"))
  const model = yield* Config.String("OLLAMA_MODEL")
  return { model, gateway: openAICompatGateway({ baseUrl: `${url.replace(/\/+$/, "")}/v1` }) }
})
