// Use case 02 through the real workflow: a scripted model stands in for the LLM, Cedar is real, approvals arrive as
// signals. Uses Temporal's time-skipping test server (downloaded by the SDK; runs where temporal.download is reachable, as in CI).
// [Unverified] never run in the authoring sandbox (host blocked): first CI run is the first run.
import {
  compileSpec,
  LlmBrain,
  ModelGateway,
  type ModelRequest,
  type ModelResponse,
  scriptedGateway,
  toolCall
} from "@agent-platform/arc-llm"
import {
  AgentRegistry,
  type AuditRecord,
  CedarPolicyLive,
  createRuntimeActivities,
  fixedLimits,
  Notifier,
  reporterLayerFromPromises,
  type RunResult,
  runtimeLayer,
  runTrace,
  type RunUpdate,
  workflowsPath
} from "@agent-platform/arc-runtime"
import { TelemetryLive } from "@agent-platform/telemetry"
import { TestWorkflowEnvironment } from "@temporalio/testing"
import { Worker } from "@temporalio/worker"
import { ConfigProvider, Effect, Layer } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { triageCatalog } from "../src/catalog"
import { demoServices } from "../src/demo-services"
import { loadTriageSpec } from "../src/spec"

let env: TestWorkflowEnvironment
beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping()
}, 120_000)
afterAll(async () => {
  await env?.teardown()
})

const results = (req: ModelRequest) => req.user.match(/kind="tool_result"/g)?.length ?? 0
/** The happy path a good model would take for ticket T-100. */
const goodModel = (req: ModelRequest): ModelResponse => {
  switch (results(req)) {
    case 0:
      return toolCall("tickets__get", { ticketId: "T-100" })
    case 1:
      return toolCall("customers__get", { customerId: "C-1" })
    case 2:
      return toolCall("tickets__route", { ticketId: "T-100", queue: "billing", priority: "high" })
    default:
      return toolCall("finish_run", {
        queue: "billing",
        priority: "high",
        rationale: "double charge on an enterprise account"
      })
  }
}

async function withRun(
  opts: {
    model: (req: ModelRequest, n: number) => ModelResponse
    approve: boolean | "never"
    maxTotalTokens?: number
    /** How many times reading a ticket fails before it works. */
    ticketFailures?: number
    /** TELEMETRY_CONTENT for this worker; unset means the default. */
    content?: "off"
    /** OTLP endpoint to export the run's spans and logs to. */
    otlp?: string
  },
  check: (
    t: {
      result: RunResult
      runId: string
      routed: string[]
      audit: AuditRecord[]
      runs: RunUpdate[]
      modelCalls: number
    }
  ) => void
) {
  const base = await loadTriageSpec()
  const spec = opts.maxTotalTokens ? { ...base, limits: { ...base.limits, maxTotalTokens: opts.maxTotalTokens } } : base
  const services = demoServices()
  const routed: string[] = []
  const get = services.tickets.get
  let failures = opts.ticketFailures ?? 0
  services.tickets.get = async (id) => {
    if (failures-- > 0) throw new Error("ticket system down: secret-host-17")
    return get(id)
  }
  const route = services.tickets.route
  services.tickets.route = async (r) => {
    routed.push(`${r.ticketId}:${r.queue}:${r.priority}`)
    return route(r)
  }
  const catalog = triageCatalog(services)
  const { declaration, impls } = await Effect.runPromise(compileSpec(spec, catalog))
  const audit: AuditRecord[] = []
  const runs: RunUpdate[] = []
  let modelCalls = 0
  const model = scriptedGateway((req, n) => {
    modelCalls++
    return opts.model(req, n)
  })
  const notifier = Layer.succeed(Notifier, {
    requested: ({ id, runId }) => Effect.sync(() => {
      if (opts.approve === "never") return
      // Signalled while the requestApproval activity is still running, so the test server cannot skip the approval window first.
      env.client.workflow.getHandle(runId).signal("approval", {
        approvalId: id,
        approved: opts.approve,
        approver: "mock-approver"
      }).catch(() => undefined)
    })
  })
  const telemetry = TelemetryLive("triage-test").pipe(
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(
      opts.otlp
        ? { OTEL_EXPORTER_OTLP_ENDPOINT: opts.otlp, OTEL_TRACES_EXPORTER: "otlp", OTEL_LOGS_EXPORTER: "otlp" }
        : {}
    )))
  )
  const services_ = runtimeLayer({
    tenant: "acme",
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    limits: fixedLimits(1000),
    notifier,
    brain: LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, model))),
    reporter: reporterLayerFromPromises({
      run: async (u: RunUpdate) => {
        runs.push(u)
      },
      audit: async (e: AuditRecord) => {
        audit.push(e)
      },
      approval: async () => undefined,
      event: async () => undefined
    })
  })
  const config = opts.content
    ? ConfigProvider.layer(ConfigProvider.fromUnknown({ TELEMETRY_CONTENT: opts.content }))
    : Layer.empty
  const { activities, dispose, ready } = createRuntimeActivities(Layer.mergeAll(services_, telemetry, config))
  await ready
  const taskQueue = `triage-${randomUUID()}`
  const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities })
  try {
    await worker.runUntil(async () => {
      const h = await env.client.workflow.start("agentRun", {
        taskQueue,
        workflowId: `run-${randomUUID()}`,
        args: [{ agentId: "ticket-triage", tenant: "acme", requester: "dave", input: { ticketId: "T-100" } }]
      })
      const result = (await h.result()) as RunResult
      await dispose() // flushes what was buffered, so the check sees all of it
      check({ result, runId: h.workflowId, routed, audit, runs, modelCalls })
    })
  } finally {
    await dispose()
  }
}

describe("use case 02: spec-driven triage on the real workflow", () => {
  it("reads, asks for approval, routes once, and returns the validated result", async () => {
    await withRun({ model: goodModel, approve: true }, (t) => {
      expect(t.result.status).toBe("succeeded")
      expect(t.result.output).toMatchObject({ queue: "billing", priority: "high" })
      expect(t.routed).toEqual(["T-100:billing:high"])
      expect(t.audit.map((a) => a.step)).toContain("approval.granted")
      expect(t.audit.find((a) => a.step === "spec")?.outcome).toMatch(/^sha256:/)
      expect(t.runs.at(-1)?.summary.spec).toMatch(/^sha256:/)
    })
  }, 60_000)

  it("a rejected approval routes nothing", async () => {
    await withRun({ model: goodModel, approve: false }, (t) => {
      expect(t.result.status).toBe("rejected")
      expect(t.routed).toEqual([])
    })
  }, 60_000)

  it("a model that invents a tool is denied and nothing runs", async () => {
    await withRun({
      model: () => toolCall("payments__refund", { orderId: "o", amount: 5000, reason: "x" }),
      approve: true
    }, (t) => {
      expect(t.result.status).toBe("denied")
      expect(t.routed).toEqual([])
    })
  }, 60_000)

  it("a model that routes to a queue outside the allowed set never reaches the approver", async () => {
    await withRun({
      model: (req) =>
        results(req) < 2
          ? goodModel(req)
          : toolCall("tickets__route", { ticketId: "T-100", queue: "executive", priority: "urgent" }),
      approve: true
    }, (t) => {
      expect(t.result.status).not.toBe("succeeded")
      expect(t.routed).toEqual([])
    })
  }, 60_000)

  it("a refusal parks the run without retrying", async () => {
    await withRun({
      model: () => ({ text: "", stop: "refusal", usage: { inputTokens: 5, outputTokens: 0 } }),
      approve: true
    }, (t) => {
      expect(t.result.status).toBe("parked")
      expect(t.modelCalls).toBe(1)
    })
  }, 60_000)

  it("the token budget ends a run that keeps reading", async () => {
    await withRun({
      model: () => toolCall("kb__search", { query: "billing" }, { inputTokens: 20_000, outputTokens: 500 }),
      approve: true,
      maxTotalTokens: 50_000
    }, (t) => {
      expect(t.result.status).toBe("budget_exceeded")
      expect(t.modelCalls).toBe(3)
    })
  }, 60_000)
})

describe("error repair and notes on the real workflow", () => {
  const route = (queue: string) => toolCall("tickets__route", { ticketId: "T-100", queue, priority: "high" })

  it("lets the model correct arguments that do not fit the tool, and only the corrected call runs", async () => {
    let sawError = false
    await withRun({
      model: (req) => {
        if (results(req) < 2) return goodModel(req)
        sawError ||= req.user.includes("kind=\"error\"")
        if (!sawError) return route("executive")
        return goodModel(req)
      },
      approve: true
    }, (t) => {
      expect(t.result.status).toBe("succeeded")
      expect(t.routed).toEqual(["T-100:billing:high"])
      expect(t.audit).toContainEqual(expect.objectContaining({ step: "repair:tickets.route", outcome: "invalid_args" }))
    })
  }, 60_000)

  it("asks again after an invalid answer, and parks once the repairs are used up", async () => {
    await withRun({
      model: () => ({ text: "billing, I think", stop: "end", usage: { inputTokens: 5, outputTokens: 5 } }),
      approve: true
    }, (t) => {
      expect(t.result.status).toBe("parked")
      expect(t.modelCalls).toBe(3)
    })
  }, 60_000)

  it("reports a failed read back to the model, without the cause, and carries its notes forward", async () => {
    let last = ""
    await withRun({
      model: (req, n) => {
        last = req.user
        return n === 0
          ? toolCall("tickets__get", { note_to_self: "start with the ticket", ticketId: "T-100" })
          : goodModel(req)
      },
      approve: true,
      ticketFailures: 3
    }, (t) => {
      expect(t.result.status).toBe("succeeded")
      expect(last).toContain("start with the ticket")
      expect(last).toContain("the tool call failed")
      expect(last).not.toContain("secret-host-17")
    })
  }, 60_000)
})

/** Keeps what was posted to it, as an OTLP/HTTP collector would receive it. */
const collector = async () => {
  const bodies: Array<{ path: string; body: any }> = []
  const server = createServer((req, res) => {
    let body = ""
    req.on("data", (c) => {
      body += c
    })
    req.on("end", () => {
      bodies.push({ path: req.url ?? "", body: JSON.parse(body) })
      res.setHeader("content-type", "application/json")
      res.end("{}")
    })
  })
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    bodies,
    url,
    spans: (): any[] =>
      bodies.filter((b) => b.path.endsWith("/v1/traces")).flatMap((b) =>
        b.body.resourceSpans.flatMap((r: any) => r.scopeSpans.flatMap((s: any) => s.spans))
      ),
    logs: (): any[] =>
      bodies.filter((b) => b.path.endsWith("/v1/logs")).flatMap((b) =>
        b.body.resourceLogs.flatMap((r: any) => r.scopeLogs.flatMap((s: any) => s.logRecords))
      ),
    close: () => {
      server.closeAllConnections()
      server.close()
    }
  }
}

describe("traceability on the real workflow", () => {
  it("puts a whole run in one trace, with audit logs, with its content readable", async () => {
    const otlp = await collector()
    let runId = ""
    await withRun({
      model: (req, n) =>
        n === 0
          ? toolCall("tickets__get", { note_to_self: "PRIVATE-NOTE", ticketId: "T-100" })
          : goodModel(req),
      approve: true,
      ticketFailures: 1,
      otlp: otlp.url
    }, (t) => {
      expect(t.result.status).toBe("succeeded")
      runId = t.runId
    })
    otlp.close()

    const { traceId, spanId } = runTrace(runId)
    const spans = otlp.spans()
    const names = new Set(spans.map((s) => s.name))
    for (const name of ["agent.run", "gen_ai.chat", "cedar.authorize", "arc.checkPolicy", "arc.callTool"]) {
      expect(names).toContain(name)
    }
    expect(new Set(spans.map((s) => s.traceId))).toEqual(new Set([traceId]))
    expect(spans.filter((s) => !s.parentSpanId)).toMatchObject([{ name: "agent.run", spanId }])
    const ids = new Set(spans.map((s) => s.spanId))
    expect(spans.filter((s) => s.parentSpanId && !ids.has(s.parentSpanId))).toEqual([])

    const audits = otlp.logs().filter((l) => l.body.stringValue === "audit")
    expect(audits.every((l) => l.traceId === traceId)).toBe(true)
    const steps = audits.map((l) => l.attributes.find((a: any) => a.key === "step").value.stringValue)
    expect(steps).toEqual(expect.arrayContaining(["spec", "approval.requested", "approval.granted", "finish"]))

    // Content is on the spans: what the model was asked and answered, and what tools were sent and returned.
    const values = (key: string) =>
      spans.flatMap((s) =>
        s.attributes.filter((x: any) => x.key === key).map((x: any) => x.value.stringValue as string)
      )
    expect(values("gen_ai.system_instructions")[0]).toContain("Triage the support ticket")
    expect(values("gen_ai.output.messages").join()).toContain("PRIVATE-NOTE")
    expect(values("arc.content.tool.arguments").join()).toContain("T-100")
    expect(values("arc.content.tool.result").join()).toContain("C-1")
    // Error causes are still removed, and the audit logs carry no content.
    expect(JSON.stringify(otlp.bodies)).not.toContain("secret-host-17")
    expect(JSON.stringify(otlp.logs())).not.toContain("PRIVATE-NOTE")
  }, 60_000)

  it("leaves content out when TELEMETRY_CONTENT is off", async () => {
    const otlp = await collector()
    await withRun({
      model: (req, n) =>
        n === 0
          ? toolCall("tickets__get", { note_to_self: "PRIVATE-NOTE", ticketId: "T-100" })
          : goodModel(req),
      approve: true,
      content: "off",
      otlp: otlp.url
    }, (t) => expect(t.result.status).toBe("succeeded"))
    otlp.close()
    const sent = JSON.stringify(otlp.bodies)
    expect(sent).toContain("arc.model.request_hash")
    expect(sent).not.toMatch(/PRIVATE-NOTE|double charge|arc\.content|gen_ai\.input/)
  }, 60_000)
})
