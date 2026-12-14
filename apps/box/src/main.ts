import { ModelGateway, openAICompatGateway, routingGateway } from "@agent-platform/arc-llm"
import { Effect } from "effect"
import { boxServer } from "./server"
import { reply } from "./step"

// The edge. MODEL_PROVIDER is the `model.provider` of the specs this box serves and MODEL_URL its OpenAI-compatible base
// URL. Neither has a default: a box nobody configured does not start. It takes no model key.

const required = (name: string) => {
  const value = process.env[name]
  if (!value) {
    console.error(`${name} is required`)
    process.exit(1)
  }
  return value
}

const provider = required("MODEL_PROVIDER")
const gateway = routingGateway(provider, { [provider]: openAICompatGateway({ baseUrl: required("MODEL_URL") }) })
const server = boxServer((body, signal) =>
  Effect.runPromise(reply(body).pipe(Effect.provideService(ModelGateway, gateway)), { signal })
)
server.listen(Number(process.env.PORT ?? 8080), "0.0.0.0")
// It is the first process of its container, which the system does not stop by itself.
process.on("SIGTERM", () => server.close(() => process.exit(0)))
