import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { atTry, toTemporalError } from "../src/activities"
import {
  AgentRegistry,
  type ApprovalRecord,
  type AuditRecord,
  Brain,
  BrainFailed,
  core,
  CurrentRun,
  fixedLimits,
  Notifier,
  Policy,
  type PolicyDecision,
  PolicyUnavailable,
  PolicyViolation,
  Recorder,
  recorderFor,
  RecordFailed,
  Registry,
  Reporter,
  ReportFailed,
  type RunEvent,
  type RunEventBody,
  runtimeLayer,
  type RunUpdate,
  type ToolDescriptor,
  ToolFailed,
  WrongTenant
} from "../src/index"

// Core programs against in-memory test layers: no Temporal, no Cedar, no timers.
const read: ToolDescriptor = {
  name: "t.get",
  description: "Read",
  sideEffect: "read",
  classification: "internal",
  capability: "t.read",
  parameters: { id: { type: "string" } },
  summaryFields: ["id"]
}
const write: ToolDescriptor = {
  name: "t.put",
  description: "Write",
  sideEffect: "write",
  classification: "internal",
  capability: "t.write",
  parameters: { id: { type: "string" }, amount: { type: "number" } },
  idempotent: true,
  summaryFields: ["id", "amount"],
  amountField: "amount"
}
const agent = {
  id: "a",
  name: "A",
  description: "",
  riskTier: "standard" as const,
  tools: [read, write],
  limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
}

function harness(
  opts: { decision?: PolicyDecision; allowed?: boolean; policyDown?: boolean; proposal?: unknown } = {}
) {
  const calls: string[] = []
  const approvals: ApprovalRecord[] = []
  const notified: ApprovalRecord[] = []
  /** Reports and record entries, in the order they were sent. */
  const sent: string[] = []
  const runs: RunUpdate[] = []
  const registry = new AgentRegistry().register(agent, {
    "t.get": () =>
      Effect.sync(() => {
        calls.push("t.get")
        return {}
      }),
    "t.put": () =>
      Effect.sync(() => {
        calls.push("t.put")
        return { ok: true }
      })
  })
  const down = Effect.fail(new PolicyUnavailable({ cause: "down" }))
  const layer = Layer.merge(
    Layer.succeed(Recorder, {
      write: (e) =>
        Effect.sync(() => {
          sent.push(`record:${e.kind}`)
        })
    }),
    runtimeLayer({
      tenant: "t",
      registry,
      limits: fixedLimits(1000),
      policy: Layer.succeed(Policy, {
        decide: () => opts.policyDown ? down : Effect.succeed(opts.decision ?? "allow"),
        isAllowed: () => opts.policyDown ? down : Effect.succeed(opts.allowed ?? true)
      }),
      brain: Layer.succeed(Brain, { next: () => Effect.succeed(opts.proposal ?? { type: "finish", output: {} }) }),
      reporter: Layer.succeed(Reporter, {
        run: (u: RunUpdate) =>
          Effect.sync(() => {
            sent.push(`run:${u.status}`)
            runs.push(u)
          }),
        turn: () => Effect.succeed(true),
        audit: (_e: AuditRecord) => Effect.void,
        event: () => Effect.void,
        approval: (a: ApprovalRecord) =>
          Effect.sync(() => {
            approvals.push(a)
          })
      }),
      notifier: Layer.succeed(Notifier, {
        requested: (a) =>
          Effect.sync(() => {
            notified.push(a)
          })
      })
    })
  )
  return { layer, calls, approvals, notified, sent, runs }
}

describe("core programs with test layers", () => {
  describe("a worker carries out only its own tenant's runs", () => {
    const input = { agentId: "a", tenant: "other", requester: "u", input: {} }
    it("refuses another tenant's run at its start, before it is reported or recorded", async () => {
      const h = harness()
      const e = await Effect.runPromise(
        Effect.flip(
          core.startRun(input).pipe(
            Effect.provideService(CurrentRun, { runId: "r1", scheduledAt: "2026-12-15T10:00:00.000Z" }),
            Effect.provide(h.layer)
          )
        )
      )
      expect(e).toBeInstanceOf(WrongTenant)
      expect(h.sent).toEqual([])
      expect(toTemporalError(e)).toMatchObject({ type: "WrongTenant", nonRetryable: true })
    })
    it("refuses another tenant's policy check and tool call, and calls nothing", async () => {
      const h = harness()
      const request = { agentId: "a", tool: "t.get", args: { id: "1" }, budgetRemainingPct: 100, tenant: "other" }
      const checked = await Effect.runPromise(Effect.flip(core.checkPolicy(request).pipe(Effect.provide(h.layer))))
      expect(checked._tag).toBe("WrongTenant")
      const called = await Effect.runPromise(
        Effect.flip(
          core.callTool({ ...request, runId: "r", idempotencyKey: "r:0:t.get", approved: false }).pipe(
            Effect.provide(h.layer)
          )
        )
      )
      expect(called._tag).toBe("WrongTenant")
      expect(h.calls).toEqual([])
    })
    it("reports its own tenant's run before recording anything for it", async () => {
      const h = harness()
      const agent = await Effect.runPromise(
        core.startRun({ ...input, tenant: "t", trial: {} }).pipe(
          Effect.provideService(CurrentRun, { runId: "r1", scheduledAt: "2026-12-15T10:00:00.000Z" }),
          Effect.provide(h.layer)
        )
      )
      expect(agent.id).toBe("a")
      expect(h.sent).toEqual(["run:queued", "record:input"])
      expect(h.runs[0]).toEqual({
        runId: "r1",
        tenant: "t",
        agentId: "a",
        requester: "u",
        status: "queued", // it has yet to ask for its turn
        startedAt: "2026-12-15T10:00:00.000Z",
        summary: {},
        trial: true
      })
    })
    it("outside an activity of a run, starts without reporting", async () => {
      const h = harness()
      await Effect.runPromise(core.startRun({ ...input, tenant: "t" }).pipe(Effect.provide(h.layer)))
      expect(h.sent).toEqual(["record:input"])
    })
  })

  it("callTool runs the tool when the last gate allows it", async () => {
    const h = harness()
    const out = await Effect.runPromise(
      core.callTool({
        agentId: "a",
        tool: "t.get",
        args: { id: "1" },
        runId: "r",
        tenant: "t",
        idempotencyKey: "k",
        approved: false,
        budgetRemainingPct: 100
      }).pipe(Effect.provide(h.layer))
    )
    expect(out).toEqual({})
    expect(h.calls).toEqual(["t.get"])
  })

  it("callTool fails with PolicyViolation and never runs the tool when the gate denies", async () => {
    const h = harness({ allowed: false })
    const e = await Effect.runPromise(
      Effect.flip(
        core.callTool({
          agentId: "a",
          tool: "t.put",
          args: { id: "1", amount: 5 },
          runId: "r",
          tenant: "t",
          idempotencyKey: "k",
          approved: false,
          budgetRemainingPct: 100
        }).pipe(Effect.provide(h.layer))
      )
    )
    expect(e._tag).toBe("PolicyViolation")
    expect(h.calls).toEqual([])
  })

  it("an unknown tool is a typed RegistryError, not a defect", async () => {
    const h = harness()
    const e = await Effect.runPromise(
      Effect.flip(
        core.callTool({
          agentId: "a",
          tool: "nope",
          args: {},
          runId: "r",
          tenant: "t",
          idempotencyKey: "k",
          approved: true,
          budgetRemainingPct: 100
        }).pipe(Effect.provide(h.layer))
      )
    )
    expect(e._tag).toBe("RegistryError")
  })

  describe("a trial", () => {
    const trialCall = (tool: string, args: Record<string, string | number>) =>
      core.callTool({
        agentId: "a",
        tool,
        args,
        runId: "r",
        tenant: "t",
        idempotencyKey: "k",
        approved: true,
        budgetRemainingPct: 100,
        trial: true
      })

    it("callTool refuses a write even when policy would allow it, and records the refusal", async () => {
      const h = harness({ allowed: true })
      const written: RunEventBody[] = []
      const e = await Effect.runPromise(
        Effect.flip(
          trialCall("t.put", { id: "1", amount: 5 }).pipe(
            Effect.provideService(Recorder, { write: (b) => Effect.sync(() => void written.push(b)) }),
            Effect.provide(h.layer)
          )
        )
      )
      expect(e._tag).toBe("PolicyViolation")
      expect(h.calls).toEqual([])
      expect(written).toMatchObject([{ kind: "policy", tool: "t.put", decision: "deny" }])
    })

    it("callTool still makes a read", async () => {
      const h = harness()
      await Effect.runPromise(trialCall("t.get", { id: "1" }).pipe(Effect.provide(h.layer)))
      expect(h.calls).toEqual(["t.get"])
    })

    it("holdWrite records the call it would make and makes none", async () => {
      const h = harness()
      const written: RunEventBody[] = []
      await Effect.runPromise(
        core.holdWrite({ agentId: "a", tool: "t.put", args: { id: "1", amount: 5 }, step: 2 }).pipe(
          Effect.provideService(Recorder, { write: (b) => Effect.sync(() => void written.push(b)) }),
          Effect.provide(h.layer)
        )
      )
      expect(written).toEqual([{ kind: "would_write", step: 2, tool: "t.put", args: { id: "1", amount: 5 } }])
      expect(h.calls).toEqual([])
    })

    it("callTool refuses any call in a test, which answers from its recording", async () => {
      const h = harness()
      const e = await Effect.runPromise(
        Effect.flip(
          core.callTool({
            agentId: "a",
            tool: "t.get",
            args: { id: "1" },
            runId: "r",
            tenant: "t",
            idempotencyKey: "k",
            approved: false,
            budgetRemainingPct: 100,
            trial: true,
            replaying: true
          }).pipe(Effect.provide(h.layer))
        )
      )
      expect(e._tag).toBe("PolicyViolation")
      expect(h.calls).toEqual([])
    })

    it("replayTool records the call and the recorded answer, and calls nothing", async () => {
      const h = harness()
      const written: RunEventBody[] = []
      const replay = (answer: Parameters<typeof core.replayTool>[0]["answer"]) =>
        Effect.runPromise(
          core.replayTool({
            agentId: "a",
            tool: "t.put",
            args: { id: "1", amount: 5 },
            idempotencyKey: "r:2:t.put",
            approved: true,
            step: 2,
            answer
          })
            .pipe(
              Effect.provideService(Recorder, { write: (b) => Effect.sync(() => void written.push(b)) }),
              Effect.provide(h.layer)
            )
        )
      const args = { id: "1", amount: 5 }
      expect(await replay({ tool: "t.put", args, ok: true, result: { ok: 7 } })).toEqual({
        ok: true,
        result: { ok: 7 }
      })
      expect(await replay({ tool: "t.put", args, ok: false, problem: "the tool call failed" })).toEqual({ ok: false })
      expect(h.calls).toEqual([])
      expect(written).toEqual([
        {
          kind: "tool_call",
          step: 2,
          tool: "t.put",
          args,
          sideEffect: "write",
          approved: true,
          idempotencyKey: "r:2:t.put",
          replayed: true
        },
        { kind: "tool_result", step: 2, tool: "t.put", durationMs: 0, ok: true, result: { ok: 7 } },
        {
          kind: "tool_call",
          step: 2,
          tool: "t.put",
          args,
          sideEffect: "write",
          approved: true,
          idempotencyKey: "r:2:t.put",
          replayed: true
        },
        { kind: "tool_result", step: 2, tool: "t.put", durationMs: 0, ok: false, problem: "the tool call failed" }
      ])
    })

    it("holdWrite checks the arguments as a real call would", async () => {
      const h = harness()
      const e = await Effect.runPromise(
        Effect.flip(
          core.holdWrite({ agentId: "a", tool: "t.put", args: { id: 1 } }).pipe(Effect.provide(h.layer))
        )
      )
      expect(e._tag).toBe("InvalidArgs")
    })
  })

  it("policy unavailable surfaces as PolicyUnavailable (callers deny)", async () => {
    const h = harness({ policyDown: true })
    const e = await Effect.runPromise(
      Effect.flip(
        core.checkPolicy({ tenant: "t", agentId: "a", tool: "t.get", args: { id: "1" }, budgetRemainingPct: 100 })
          .pipe(
            Effect.provide(h.layer)
          )
      )
    )
    expect(e._tag).toBe("PolicyUnavailable")
  })

  it("nextStep rejects a malformed proposal as BrainFailed", async () => {
    const h = harness({ proposal: { type: "tool", args: {} } })
    const e = await Effect.runPromise(
      Effect.flip(core.nextStep({ agentId: "a", input: {}, step: 0, history: [] }).pipe(Effect.provide(h.layer)))
    )
    expect(e._tag).toBe("BrainFailed")
  })

  it("requestApproval reports the approval with the amount and notifies once", async () => {
    const h = harness()
    await Effect.runPromise(
      core.requestApproval({
        approvalId: "ap1",
        runId: "r",
        tenant: "t",
        requester: "u",
        agentId: "a",
        tool: "t.put",
        args: { id: "1", amount: 42 },
        waitMs: 3_600_000
      }).pipe(Effect.provide(h.layer))
    )
    expect(h.approvals).toHaveLength(1)
    expect(h.approvals[0]).toMatchObject({ id: "ap1", amount: 42, summary: { id: "1", amount: 42 }, waitMs: 3_600_000 })
    expect(h.notified).toHaveLength(1)
  })

  describe("declared parameters", () => {
    const flip = (args: Record<string, string | number | boolean>, tool = "t.put") => {
      const h = harness()
      return Effect.runPromise(
        Effect.flip(
          core.checkPolicy({ tenant: "t", agentId: "a", tool, args, budgetRemainingPct: 100 }).pipe(
            Effect.provide(h.layer)
          )
        )
      )
    }
    it("rejects a missing, mistyped, non-finite or undeclared argument before policy runs", async () => {
      for (
        const args of <Array<Record<string, string | number | boolean>>> [
          { id: "1" },
          { id: 1, amount: 5 },
          { id: "1", amount: "5" },
          { id: "1", amount: Number.NaN },
          { id: "1", amount: 5, extra: true },
          // What every object inherits is not declared by that.
          { id: "1", amount: 5, constructor: "x" },
          { id: "1", amount: 5, toString: "x" },
          JSON.parse(`{ "id": "1", "amount": 5, "__proto__": "x" }`)
        ]
      ) {
        expect((await flip(args))._tag).toBe("InvalidArgs")
      }
    })
    it("accepts exactly the declared arguments", async () => {
      const h = harness({ decision: "require_approval" })
      const v = await Effect.runPromise(
        core.checkPolicy({
          tenant: "t",
          agentId: "a",
          tool: "t.put",
          args: { id: "1", amount: 5 },
          budgetRemainingPct: 100
        }).pipe(
          Effect.provide(h.layer)
        )
      )
      expect(v).toBe("require_approval")
    })
    it("callTool and requestApproval enforce them too, so the tool never runs on bad arguments", async () => {
      const h = harness()
      const e = await Effect.runPromise(
        Effect.flip(
          core.callTool({
            agentId: "a",
            tool: "t.get",
            args: {},
            runId: "r",
            tenant: "t",
            idempotencyKey: "k",
            approved: true,
            budgetRemainingPct: 100
          }).pipe(Effect.provide(h.layer))
        )
      )
      expect(e._tag).toBe("InvalidArgs")
      expect(h.calls).toEqual([])
      const e2 = await Effect.runPromise(
        Effect.flip(
          core.requestApproval({
            approvalId: "ap",
            runId: "r",
            tenant: "t",
            requester: "u",
            agentId: "a",
            tool: "t.put",
            args: { id: "1" }
          }).pipe(Effect.provide(h.layer))
        )
      )
      expect(e2._tag).toBe("InvalidArgs")
    })
  })
})

describe("enum parameters and usage", () => {
  const routed: ToolDescriptor = {
    ...read,
    name: "t.route",
    parameters: { queue: { type: "string", enum: ["a", "b"] } }
  }
  it("rejects a value outside the declared set before policy", async () => {
    const ok = await Effect.runPromise(core.checkArgs(routed, { queue: "a" }))
    expect(ok).toBeUndefined()
    const err = await Effect.runPromise(Effect.flip(core.checkArgs(routed, { queue: "c" })))
    expect(err).toMatchObject({ _tag: "InvalidArgs" })
  })
  it("a brain's proposal may carry token usage, and a negative count is invalid", async () => {
    const h = harness({ proposal: { type: "finish", output: {}, usage: { inputTokens: 10, outputTokens: 2 } } })
    expect(
      await Effect.runPromise(
        core.nextStep({ agentId: "a", input: {}, step: 0, history: [] }).pipe(Effect.provide(h.layer))
      )
    ).toMatchObject({ usage: { inputTokens: 10 } })
    const bad = harness({ proposal: { type: "finish", output: {}, usage: { inputTokens: -1, outputTokens: 0 } } })
    await expect(
      Effect.runPromise(
        core.nextStep({ agentId: "a", input: {}, step: 0, history: [] }).pipe(Effect.provide(bad.layer))
      )
    ).rejects.toMatchObject({ _tag: "BrainFailed" })
  })
})

describe("a run held to its versions", () => {
  const call = (pinned: { spec: string; integrations?: Record<string, string> }) => ({
    agentId: "a",
    tool: "t.put",
    args: { id: "1", amount: 1 },
    runId: "r",
    tenant: "t",
    idempotencyKey: "k",
    approved: true,
    budgetRemainingPct: 100,
    pinned
  })
  const spec = "sha256:spec"
  const served = { ...agent, specHash: spec, integrations: { stock: "sha256:one" } }
  const layerFor = () => {
    const h = harness()
    const registry = new AgentRegistry().register(served, {
      "t.get": () => Effect.succeed({}),
      "t.put": () =>
        Effect.sync(() => {
          h.calls.push("t.put")
          return {}
        })
    })
    return { ...h, layer: Layer.merge(h.layer, Layer.succeed(Registry, registry)) }
  }

  it("works while the worker has what the run started with", async () => {
    const h = layerFor()
    await Effect.runPromise(
      core.callTool(call({ spec, integrations: { stock: "sha256:one" } })).pipe(Effect.provide(h.layer))
    )
    expect(h.calls).toEqual(["t.put"])
  })

  it.each([
    ["another spec", { spec: "sha256:other", integrations: { stock: "sha256:one" } }],
    ["another version of an API", { spec, integrations: { stock: "sha256:two" } }],
    ["an API that was not there", { spec }]
  ])("calls no tool and no model for %s", async (_, pinned) => {
    const h = layerFor()
    const tool = await Effect.runPromise(Effect.flip(core.callTool(call(pinned)).pipe(Effect.provide(h.layer))))
    expect(tool._tag).toBe("DefinitionChanged")
    const think = await Effect.runPromise(Effect.flip(
      core.nextStep({ agentId: "a", input: {}, step: 0, history: [], pinned }).pipe(Effect.provide(h.layer))
    ))
    expect(think._tag).toBe("DefinitionChanged")
    expect(h.calls).toEqual([])
  })
})

describe("a tool that can be called from another worker's machine and not from here", () => {
  const callWith = async (here: boolean, tool = "t.put") => {
    const h = harness()
    const made = (name: string) =>
      Object.assign(() =>
        Effect.sync(() => {
          h.calls.push(name)
          return {}
        }), { here: Effect.succeed(here) })
    const registry = new AgentRegistry().register(agent, { "t.get": made("t.get"), "t.put": made("t.put") })
    const program = core.callTool({
      ...{ agentId: "a", tool, args: { id: "1", amount: 1 }, runId: "r", tenant: "t", idempotencyKey: "k" },
      ...{ approved: true, budgetRemainingPct: 100 }
    }).pipe(
      Effect.provide(Layer.merge(h.layer, Layer.succeed(Registry, registry)))
    )
    return { ...h, outcome: await Effect.runPromise(Effect.result(program)) }
  }

  it.each(["t.get", "t.put"])("is left to that worker, before anything is done or recorded: %s", async (tool) => {
    const h = await callWith(false, tool)
    expect(h.outcome).toMatchObject({ _tag: "Failure", failure: { _tag: "ServedElsewhere", tool } })
    expect(h.calls).toEqual([])
    expect(h.sent).toEqual([])
    // Not tried again as it is: the workflow asks for it anew, on any worker.
    if (h.outcome._tag === "Failure") {
      expect(toTemporalError(h.outcome.failure)).toMatchObject({ type: "ServedElsewhere", nonRetryable: true })
    }
  })

  it("is called from here when it can be", async () => {
    const h = await callWith(true)
    expect(h.outcome._tag).toBe("Success")
    expect(h.calls).toEqual(["t.put"])
  })
})

describe("starting a run only with the agent it was started for", () => {
  const input = { agentId: "a", tenant: "t", requester: "dave", input: {} }
  const spec = "sha256:spec"
  const start = async (over: Record<string, unknown>, options?: { onlyIfExpected: boolean }) => {
    const h = harness()
    const registry = new AgentRegistry().register(
      { ...agent, specHash: spec, integrations: { stock: "sha256:one" } },
      { "t.get": () => Effect.succeed({}), "t.put": () => Effect.succeed({}) }
    )
    return Effect.runPromise(
      Effect.result(core.startRun({ ...input, ...over }, options)).pipe(
        Effect.provide(Layer.merge(h.layer, Layer.succeed(Registry, registry)))
      )
    )
  }
  const release = (agent: string, one = "sha256:one") => ({ release: { id: "r", agent, integrations: { stock: one } } })
  const parent = (agent: string) => ({
    parent: { runId: "lead", step: 1, depth: 2, expect: { agent, integrations: { stock: "sha256:one" } } }
  })

  it.each([
    ["what a manager admitted", release(spec)],
    ["what its builder saw", { trial: { agent: spec } }],
    ["what its lead holds it to", parent(spec)],
    ["nothing in particular", {}]
  ])("starts it with %s", async (_, over) => {
    expect(await start(over, { onlyIfExpected: true })).toMatchObject({ _tag: "Success" })
  })

  it.each([
    ["another version than the admitted one", release("sha256:other")],
    ["another version of an API", release(spec, "sha256:two")],
    ["a team the agent does not have", { release: { ...release(spec).release, team: { helper: { agent: "x" } } } }],
    ["another version than its builder saw", { trial: { agent: "sha256:other" } }],
    ["another version than its lead saw", parent("sha256:other")],
    ["an agent this worker does not know", { agentId: "unknown" }]
  ])("leaves it to another worker for %s", async (_, over) => {
    expect(await start(over, { onlyIfExpected: true })).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "DefinitionChanged" }
    })
  })
})

describe("the run record", () => {
  const at = { runId: "run-1", activityId: "7", attempt: 2 }

  it("keeps two entries of the same kind written by one activity", async () => {
    const written: RunEvent[] = []
    await Effect.runPromise(Effect.gen(function*() {
      const recorder = yield* recorderFor({ ...at, write: (e) => Effect.sync(() => void written.push(e)) })
      yield* recorder.write({ kind: "message", step: 1, from: "agent", text: "one" })
      yield* recorder.write({ kind: "message", step: 1, from: "user", text: "two", by: "dave" })
    }))
    expect(written.map((e) => e.id)).toEqual(["run-1:7:2:0", "run-1:7:2:1"])
    expect(written.map((e) => e.kind === "message" && e.text)).toEqual(["one", "two"])
  })

  it("fails with RecordFailed, not ReportFailed, when an entry cannot be written", async () => {
    const e = await Effect.runPromise(Effect.flip(Effect.gen(function*() {
      const recorder = yield* recorderFor({ ...at, write: () => Effect.fail(new ReportFailed({ cause: "down" })) })
      yield* recorder.write({ kind: "message", step: 1, from: "agent", text: "one" })
    })))
    expect(e).toBeInstanceOf(RecordFailed)
  })

  it("tells Temporal a record failure from a failure to report the run's status", () => {
    expect(toTemporalError(new RecordFailed({ cause: "down" }))).toMatchObject({ type: "RecordFailed" })
    const report = toTemporalError(new ReportFailed({ cause: "down" }))
    expect(report).toBeInstanceOf(ReportFailed)
    expect((report as { type?: string }).type).toBeUndefined()
  })
})

describe("how often a step is made again", () => {
  const tool = (cause: unknown) => new ToolFailed({ tool: "tickets.get", cause })
  const model = new BrainFailed({ cause: "overloaded" })

  it("asks a model or a tool that fails three times", () => {
    for (const e of [model, tool("timeout"), tool(new Error("refused"))]) {
      expect(atTry(2, true)(e)).toBe(e)
      expect(atTry(3, true)(e)).toMatchObject({ type: e._tag, nonRetryable: true })
    }
  })

  it("waits for a control API that is away, longer each time, and so for what a call must ask it first", () => {
    const away = [
      new RecordFailed({ cause: "down" }),
      new PolicyUnavailable({ cause: "down" }),
      ...["control_api_unavailable", "login_unavailable", "no_ledger"].map(tool)
    ]
    for (const e of away) {
      const waits = [1, 3, 9].map((n) => atTry(n, true)(e))
      expect(waits.map((f) => (f as { nextRetryDelay?: unknown }).nextRetryDelay)).toEqual([500, 2_000, 30_000])
      expect(waits[2]).toMatchObject({ type: e._tag, nonRetryable: false })
    }
  })

  it("does not pay a model a fourth time for an answer nobody can keep", () => {
    expect(atTry(3, false)(new RecordFailed({ cause: "down" }))).toMatchObject({
      type: "RecordFailed",
      nonRetryable: true
    })
  })

  it("never makes again what policy refused", () => {
    expect(atTry(1, true)(new PolicyViolation({ tool: "tickets.get" }))).toMatchObject({ nonRetryable: true })
  })
})
