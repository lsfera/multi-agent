import { ConfigProvider, Effect, Layer } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it } from "vitest"
import { TelemetryLive } from "../src/index"

const collector = async () => {
  const bodies: Array<{ path: string; body: string }> = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (c) => {
      body += c
    })
    req.on("end", () => {
      bodies.push({ path: req.url ?? "", body })
      res.setHeader("content-type", "application/json")
      res.end("{}")
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return {
    bodies,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}

const traced = Effect.withSpan("arc.test", { attributes: { runId: "r1" } })(Effect.void)

describe("telemetry", () => {
  it("exports spans to the configured OTLP endpoint when the layer's scope closes", async () => {
    const c = await collector()
    const env = ConfigProvider.fromUnknown({ OTEL_EXPORTER_OTLP_ENDPOINT: c.url, OTEL_TRACES_EXPORTER: "otlp" })
    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(traced, TelemetryLive("test-service").pipe(Layer.provide(ConfigProvider.layer(env))))
      )
    )
    c.close()
    const traces = c.bodies.find((b) => b.path.endsWith("/v1/traces"))
    expect(traces).toBeDefined()
    expect(traces!.body).toContain("arc.test")
    expect(traces!.body).toContain("test-service")
  })

  it("sends nothing when no endpoint is configured", async () => {
    const c = await collector()
    const env = ConfigProvider.fromUnknown({})
    await Effect.runPromise(
      Effect.scoped(
        Effect.provide(traced, TelemetryLive("test-service").pipe(Layer.provide(ConfigProvider.layer(env))))
      )
    )
    c.close()
    expect(c.bodies).toEqual([])
  })
})
