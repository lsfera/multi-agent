import { Config, Effect } from "effect"
import { readFile } from "node:fs/promises"
import { decodeIntegration } from "./definition"
import { serveRest } from "./server"

// Runs the REST server for one integration. It never runs open: token settings are required.

const main = Effect.gen(function*() {
  const file = yield* Config.String("INTEGRATION_FILE")
  const issuer = yield* Config.String("MCP_OIDC_ISSUER")
  const audience = yield* Config.String("MCP_OIDC_AUDIENCE")
  const hosts = yield* Config.String("REST_INTERNAL_HOSTS").pipe(Config.withDefault(""))
  const port = yield* Config.Number("REST_PORT").pipe(Config.withDefault(5000))
  const integration = yield* Effect.tryPromise(async () => JSON.parse(await readFile(file, "utf8")) as unknown).pipe(
    Effect.flatMap(decodeIntegration)
  )
  const internalHosts = new Set(hosts.split(",").map((h) => h.trim()).filter(Boolean))
  yield* Effect.tryPromise(() =>
    serveRest({ integration, auth: { issuer, audience }, internalHosts, port, host: "0.0.0.0" })
  )
  yield* Effect.log(`serving ${integration.tools.length} operations of ${integration.id} on port ${port}`)
})

Effect.runPromise(main).catch((error) => {
  console.error(error)
  process.exit(1)
})
