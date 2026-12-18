import { runTrace } from "@agent-platform/arc-runtime"
import { TelemetryLive } from "@agent-platform/telemetry"
import { ConfigProvider, Layer } from "effect"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { describe, expect, it } from "vitest"
import { createApp, demoUsers, DevAuthenticator } from "../src"
import { freshStore } from "./support/store"
import { freshTemporal, openSampleRuns } from "./support/temporal"

// A real Temporal, a namespace of its own for this file.
const temporal = await freshTemporal()
await openSampleRuns(temporal.controller) // the sample runs are going, as in a deployment

/** Keeps the log records posted to it, as an OTLP/HTTP collector would receive them. */
const collector = async () => {
  const logs: any[] = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (c) => {
      body += c
    })
    req.on("end", () => {
      if (req.url?.endsWith("/v1/logs")) {
        for (const r of JSON.parse(body).resourceLogs) for (const s of r.scopeLogs) logs.push(...s.logRecords)
      }
      res.setHeader("content-type", "application/json")
      res.end("{}")
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  return {
    logs,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}
const attr = (log: any, key: string): string | undefined =>
  log.attributes.find((a: any) => a.key === key)?.value.stringValue

describe("traceability of console actions", () => {
  it("logs who was allowed or refused, and puts the decision in the run's trace", async () => {
    const otlp = await collector()
    const { store } = await freshStore({ sample: true })
    const devAuth = new DevAuthenticator("test-secret", demoUsers)
    const app = createApp({
      store,
      auth: devAuth,
      devAuth,
      controller: temporal.controller,
      telemetry: TelemetryLive("test-api").pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({
          OTEL_EXPORTER_OTLP_ENDPOINT: otlp.url,
          OTEL_LOGS_EXPORTER: "otlp"
        })))
      )
    })
    const as = (userId: string) => ({
      authorization: `Bearer ${devAuth.issue(userId, Date.now())}`,
      "content-type": "application/json"
    })
    expect((await app.request("/api/runs/run-1/kill", { method: "POST", headers: as("alice") })).status).toBe(403)
    const decided = await app.request("/api/approvals/appr-1/decision", {
      method: "POST",
      headers: as("alice"),
      body: JSON.stringify({ approved: true, reason: "PRIVATE-REASON" })
    })
    expect(decided.status).toBe(200)
    await app.dispose()
    otlp.close()

    const decisions = otlp.logs.filter((l) => l.body.stringValue === "authorization")
    expect(decisions.map((l) => `${attr(l, "userId")} ${attr(l, "action")} ${attr(l, "decision")}`)).toEqual([
      "alice runs/kill deny",
      "alice approvals/decide allow"
    ])
    const recorded = otlp.logs.find((l) => l.body.stringValue === "audit recorded")
    expect(attr(recorded, "step")).toBe("approval.decided")
    expect(recorded.traceId).toBe(runTrace("run-1").traceId)
    expect(JSON.stringify(otlp.logs)).not.toContain("PRIVATE-REASON")
  })
})
