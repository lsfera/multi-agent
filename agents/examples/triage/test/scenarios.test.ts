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
  Notifier,
  reporterLayerFromPromises,
  type RunResult,
  runtimeLayer,
  type RunUpdate,
  workflowsPath
} from "@agent-platform/arc-runtime"
import { TestWorkflowEnvironment } from "@temporalio/testing"
import { Worker } from "@temporalio/worker"
import { Effect, Layer } from "effect"
import { randomUUID } from "node:crypto"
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
  },
  check: (
    t: { result: RunResult; routed: string[]; audit: AuditRecord[]; runs: RunUpdate[]; modelCalls: number }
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
  const { activities, dispose, ready } = createRuntimeActivities(runtimeLayer({
    registry: new AgentRegistry().register(declaration, impls),
    policy: CedarPolicyLive,
    notifier,
    brain: LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, model))),
    reporter: reporterLayerFromPromises({
      run: async (u: RunUpdate) => {
        runs.push(u)
      },
      audit: async (e: AuditRecord) => {
        audit.push(e)
      },
      approval: async () => undefined
    })
  }))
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
      check({ result: (await h.result()) as RunResult, routed, audit, runs, modelCalls })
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
