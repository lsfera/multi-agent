import type { RecordedCall } from "@agent-platform/contracts"
import { Clock, Effect, Match, Option, Ref, Schema } from "effect"
import { captureContent } from "./content"
import {
  BrainFailed,
  DefinitionChanged,
  InvalidArgs,
  InvalidRun,
  PolicyUnavailable,
  PolicyViolation,
  RecordFailed,
  RegistryError,
  ReportFailed,
  ServedElsewhere,
  ToolFailed,
  WrongTenant
} from "./errors"
import { record, recordedCall, recordedObject } from "./record"
import { agentCapabilities, canonicalHash, descriptorHash } from "./registry"
import { ProposalSchema, RunInputSchema } from "./schemas"
import {
  Brain,
  type BrainContext,
  CurrentRun,
  Limits,
  ModelCalls,
  Notifier,
  Peers,
  Policy,
  Recorder,
  Registry,
  Reporter,
  ServedTenant
} from "./services"
import { DELEGATE_TOOL } from "./signals"
import { optional } from "./text"
import type {
  AgentDeclaration,
  AmountCap,
  ApprovalRecord,
  Args,
  AuditRecord,
  ModelCall,
  Pinned,
  PolicyDecision,
  PolicyRequest,
  Proposal,
  RunInput,
  RunUpdate,
  ToolDescriptor
} from "./types"
import { isExpected } from "./versions"

// Pure Effect programs: no I/O of their own, no runtime. Entrypoints (activities, tests) run them.
//
// Each program records what it does with `record`. Where a failure is recorded with `Effect.tapError(... record ...)`,
// a failure to write that entry replaces the original error with RecordFailed, on purpose: the run then stops on what
// could not be recorded instead of carrying on.

// A declared amount field must hold a finite, non-negative number. Anything else fails the call instead of
// defaulting to 0, because a 0 would slip under the policy cap. As given: an approver sees what will be paid.
const amountOf = (tool: string, args: Args, field?: string): Effect.Effect<number, InvalidArgs> => {
  if (!field) return Effect.succeed(0)
  const v = args[field]
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= Number.MAX_SAFE_INTEGER
    ? Effect.succeed(v)
    : Effect.fail(new InvalidArgs({ tool, reason: `${field} must be a finite non-negative number` }))
}

/** A call must match the tool's declared parameters exactly: no missing, mistyped, non-finite or undeclared arguments. */
export const checkArgs = (descriptor: ToolDescriptor, args: Args): Effect.Effect<void, InvalidArgs> => {
  const fail = (reason: string) => Effect.fail(new InvalidArgs({ tool: descriptor.name, reason }))
  for (const [name, spec] of Object.entries(descriptor.parameters)) {
    const v = Object.hasOwn(args, name) ? args[name] : undefined
    if (v === undefined) {
      if (spec.required !== false) return fail(`${name} is required`)
    } else if (typeof v !== spec.type || (typeof v === "number" && !Number.isFinite(v))) {
      return fail(`${name} must be a ${spec.type}`)
    } else if (spec.enum && !spec.enum.includes(String(v))) {
      return fail(`${name} must be one of the allowed values`)
    }
  }
  for (const name of Object.keys(args)) {
    // Declared, not inherited: every object has a `constructor`.
    if (!Object.hasOwn(descriptor.parameters, name)) return fail(`${name} is not a parameter of this tool`)
  }
  return Effect.void
}

const summaryOf = (args: Args, fields: readonly string[] = []): Record<string, string | number> => {
  const out: Record<string, string | number> = {}
  for (const f of fields) {
    const v = args[f]
    if (typeof v === "string" || typeof v === "number") out[f] = v
  }
  return out
}

/** A run stays on the versions it started with: a worker that now has others must not carry it on. */
const holdTo = (agentId: string, pinned: Pinned | undefined) =>
  pinned === undefined ? Effect.void : Effect.gen(function*() {
    const registry = yield* Registry
    const changed = () => new DefinitionChanged({ agentId })
    const agent = yield* registry.agent(agentId).pipe(Effect.mapError(changed))
    const same = agent.specHash === pinned.spec &&
      canonicalHash(agent.integrations ?? {}) === canonicalHash(pinned.integrations ?? {})
    if (!same) return yield* Effect.fail(changed())
  })

/** A run of another tenant is refused before anything is read or called for it. */
const ownTenant = Effect.fn(function*(tenant: string) {
  const served = yield* ServedTenant
  if (tenant !== served.id) return yield* Effect.fail(new WrongTenant({ run: tenant, served: served.id }))
})

const policyRequest = (
  agentId: string,
  tool: string,
  args: Args,
  budgetRemainingPct: number,
  tenant: string,
  depth?: number
) =>
  Effect.gen(function*() {
    const registry = yield* Registry
    const { descriptor } = yield* registry.tool(agentId, tool)
    const agent = yield* registry.agent(agentId)
    yield* checkArgs(descriptor, args)
    const amount = yield* amountOf(tool, args, descriptor.amountField)
    if (!tenant) return yield* Effect.fail(new PolicyUnavailable({ cause: "no tenant to read the limits of" }))
    yield* ownTenant(tenant)
    // Read now, not when the run started: a limit lowered during a run holds at its next call. A call that moves
    // nothing is under every cap, so it is not read: a cap of 0, the strictest, stands in and changes no decision.
    const amountCap: AmountCap = amount === 0 ? { capped: true, cap: 0 } : yield* (yield* Limits).amountCap(tenant)
    return {
      agent,
      tool: descriptor,
      descriptorHash: descriptorHash(descriptor),
      // Policy compares whole numbers: rounded up, 1000.40 is over a limit of 1000.
      amount: Math.ceil(amount),
      amountCap,
      budgetRemainingPct,
      depth
    } satisfies PolicyRequest
  })

/** The agents of its team, as this worker has them. */
const teamOf = (agent: AgentDeclaration) =>
  Effect.flatMap(Registry, (registry) =>
    Effect.forEach(
      agent.team ?? [],
      (id) => registry.agent(id).pipe(Effect.mapError(() => new InvalidRun({ reason: `unknown team member ${id}` })))
    ))

/** A lead with the version of each member: read once, so every member run of a run is held to one version of each. */
const withMembers = (agent: AgentDeclaration): Effect.Effect<AgentDeclaration, InvalidRun, Registry> =>
  agent.team === undefined ? Effect.succeed(agent) : Effect.map(teamOf(agent), (team) => ({
    ...agent,
    members: Object.fromEntries(
      team.map((m) => [m.id, { agent: m.specHash, integrations: m.integrations }] as const)
    )
  }))

/**
 * Validates the run input and returns the agent declaration the workflow will follow. The run is reported before
 * anything is recorded, so every entry of its record belongs to a run the control API knows, of the worker's tenant.
 */
export const startRun = Effect.fn("arc.startRun")(
  function*(
    raw: unknown,
    /** Only with the agent the run was started for: without it nothing is reported, and another worker is asked. */
    options: { readonly onlyIfExpected?: boolean } = {}
  ): Effect.fn.Return<
    AgentDeclaration,
    InvalidRun | WrongTenant | DefinitionChanged | ReportFailed | RecordFailed,
    Registry | Reporter | ServedTenant | Recorder | Peers
  > {
    const input = yield* Schema.decodeUnknownEffect(RunInputSchema)(raw).pipe(
      Effect.mapError((e) => new InvalidRun({ reason: `invalid run input: ${e.message}` }))
    )
    yield* ownTenant(input.tenant)
    const registry = yield* Registry
    const found = registry.agent(input.agentId).pipe(
      Effect.mapError(() => new InvalidRun({ reason: `unknown agent ${input.agentId}` }))
    )
    if (options.onlyIfExpected) {
      const served = yield* Effect.option(Effect.flatMap(found, withMembers))
      if (Option.isNone(served) || !isExpected(served.value, input)) {
        return yield* Effect.fail(new DefinitionChanged({ agentId: input.agentId }))
      }
    }
    const agent = yield* found
    const current = yield* CurrentRun
    if (current) {
      yield* (yield* Reporter).run({
        runId: current.runId,
        tenant: input.tenant,
        agentId: agent.id,
        requester: input.requester,
        // It has yet to ask for its turn (`takeTurn`). A member of a team needs none: its lead has it.
        status: input.parent ? "running" : "queued",
        startedAt: current.scheduledAt,
        summary: agent.specHash ? { spec: agent.specHash } : {},
        ...(input.trial !== undefined || input.replay !== undefined ? { trial: true } : {}),
        // Fixed by the first report, as whose run it is and who asked are.
        ...(input.parent ? { parent: input.parent.runId } : {})
      })
    }
    yield* Effect.annotateCurrentSpan({
      agentId: agent.id,
      tenant: input.tenant,
      requester: input.requester,
      "arc.spec_hash": agent.specHash ?? "none"
    })
    yield* captureContent({ "arc.content.run.input": input.input })
    yield* record({
      kind: "input",
      agentId: agent.id,
      requester: input.requester,
      input: recordedObject(input.input)
    })
    const team = yield* teamOf(agent)
    // What a member reads reaches the lead, and through its tasks the others.
    const everyone = [agent, ...team]
    const holder = everyone.find((a) => a.tools.some((t) => t.classification === "restricted"))
    if (agent.peers?.length) {
      const peers = yield* Peers
      const unknown = agent.peers.find((id) => !peers.describe(id))
      if (unknown !== undefined) return yield* Effect.fail(new InvalidRun({ reason: `unknown peer ${unknown}` }))
      // What an agent that asks elsewhere reads, or its team does, it could send there.
      if (holder) {
        return yield* Effect.fail(new InvalidRun({ reason: "an agent with peers may hold no restricted tool" }))
      }
    }
    if (!agent.team) return agent
    // The control API holds a team made in the console to this when it is saved. One in git is held to it only here.
    const low = everyone.find((a) => a.riskTier === "low_trust")
    if (low && holder) {
      return yield* Effect.fail(
        new InvalidRun({
          reason: `${holder.id} holds a restricted tool and ${low.id} is low_trust: they cannot work in one team`
        })
      )
    }
    return yield* withMembers(agent)
  }
)

/** Why a step has no proposal, in our own words: the text of an error can quote a credential. */
const noProposal = (calls: readonly ModelCall[]) => {
  const last = calls.at(-1)
  if (!last) return "no model was called"
  if (!last.response) return "the model could not be called"
  if (last.response.stop === "refusal") return "the model refused"
  if (last.response.stop === "max_tokens") return "the model ran out of tokens before answering"
  return "the answer could not be used"
}

/** Asks the brain and validates what it proposed: a brain cannot hand the runtime a malformed step. */
export const nextStep = Effect.fn("arc.nextStep")(
  function*(
    ctx: BrainContext
  ): Effect.fn.Return<Proposal, BrainFailed | DefinitionChanged | RecordFailed, Brain | Registry | Recorder> {
    yield* Effect.annotateCurrentSpan({ agentId: ctx.agentId, step: ctx.step })
    const calls = yield* Ref.make<ReadonlyArray<ModelCall>>([])
    const started = yield* Clock.currentTimeMillis
    const recordStep = (outcome: { proposal: Record<string, unknown> } | { problem: string }) =>
      Effect.gen(function*() {
        const made = yield* Ref.get(calls)
        const now = yield* Clock.currentTimeMillis
        yield* record({
          kind: "model",
          step: ctx.step,
          calls: made.map(recordedCall),
          durationMs: now - started,
          ...outcome
        })
      })
    // Not recorded: nothing was asked, and a worker with the run's versions may do so at the next try.
    yield* holdTo(ctx.agentId, ctx.pinned)
    const proposal = yield* Effect.gen(function*() {
      const brain = yield* Brain
      const raw = yield* brain.next(ctx)
      return yield* Schema.decodeUnknownEffect(ProposalSchema)(raw).pipe(
        Effect.mapError((e) => new BrainFailed({ cause: `invalid proposal: ${e.message}` }))
      )
    }).pipe(
      Effect.provideService(ModelCalls, { add: (call) => Ref.update(calls, (made) => [...made, call]) }),
      Effect.tapError(() => Effect.flatMap(Ref.get(calls), (made) => recordStep({ problem: noProposal(made) })))
    )
    yield* Effect.annotateCurrentSpan({
      "arc.proposal": proposal.type,
      ...("tool" in proposal && proposal.tool ? { tool: proposal.tool } : {})
    })
    yield* captureContent({ "arc.content.proposal": proposal }) // scripted brains have no model span
    yield* recordStep({ proposal: recordedObject(proposal) })
    return proposal
  }
)

/** Why policy gave no answer, in our own words apart from what our own argument check says. */
const noDecision = (e: InvalidArgs | PolicyUnavailable | RegistryError | WrongTenant) =>
  Match.valueTags(e, {
    WrongTenant: () => "the run is not this worker's tenant's",
    InvalidArgs: (e) => e.message,
    PolicyUnavailable: () => "policy could not be evaluated",
    RegistryError: () => "policy could not be checked"
  })

export const checkPolicy = Effect.fn("arc.checkPolicy")(
  function*(
    r: {
      agentId: string
      tool: string
      args: Args
      budgetRemainingPct: number
      /** Whose limits apply. A request without one (from a workflow begun before it was sent) is denied. */
      tenant: string
      step?: number
      pinned?: Pinned | undefined
      depth?: number | undefined
    }
  ) {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, tool: r.tool })
    const entry = {
      kind: "policy" as const,
      ...optional("step", r.step),
      tool: r.tool,
      args: recordedObject(r.args)
    }
    yield* holdTo(r.agentId, r.pinned)
    const { decision, req } = yield* Effect.gen(function*() {
      // Here as well as at the call: a denied call never gets that far.
      yield* captureContent({ "arc.content.tool.arguments": r.args })
      const policy = yield* Policy
      const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct, r.tenant, r.depth)
      const decision: PolicyDecision = yield* policy.decide(req)
      return { decision, req }
    }).pipe(Effect.tapError((e) => record({ ...entry, problem: noDecision(e) })))
    yield* record({ ...entry, decision })
    yield* Effect.annotateCurrentSpan({
      "arc.policy.decision": decision,
      "arc.policy.amount": req.amount,
      "arc.policy.amount_capped": req.amountCap.capped,
      "arc.policy.amount_cap": req.amountCap.cap,
      "arc.policy.budget_remaining_pct": req.budgetRemainingPct,
      "arc.tool.descriptor_hash": req.descriptorHash
    })
    return decision
  }
)

/** Handing out tasks, as policy sees it: a read any lead may make, within the depth and budget rules. */
const DELEGATION: ToolDescriptor = {
  name: DELEGATE_TOOL,
  description: "Hand tasks to members of the team",
  sideEffect: "read",
  classification: "internal",
  capability: "agents.delegate",
  parameters: {}
}

/**
 * Before a lead's members start: each is in its team, and policy allows it. Recorded with the run ids they will have,
 * so the lead's record leads to theirs.
 */
export const authorizeDelegation = Effect.fn("arc.authorizeDelegation")(
  function*(r: {
    agentId: string
    tenant: string
    tasks: ReadonlyArray<{ agent: string; task: string; runId: string }>
    step: number
    budgetRemainingPct: number
    depth?: number | undefined
    pinned?: Pinned | undefined
  }) {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, tool: DELEGATE_TOOL })
    yield* holdTo(r.agentId, r.pinned)
    yield* ownTenant(r.tenant)
    const registry = yield* Registry
    const policy = yield* Policy
    const agent = yield* registry.agent(r.agentId)
    const peers = yield* Peers
    const stranger = r.tasks.find((t) => !agent.team?.includes(t.agent) && !agent.peers?.includes(t.agent))
    if (stranger) {
      return yield* Effect.fail(
        new InvalidArgs({ tool: DELEGATE_TOOL, reason: `${stranger.agent} is not in this agent's team` })
      )
    }
    yield* captureContent({ "arc.content.tool.arguments": r.tasks })
    const asked = [...new Set(r.tasks.map((t) => t.agent))]
    // Its team is one question for policy; each peer asked is its own, as what may be sent to each differs.
    const questions: ToolDescriptor[] = asked.some((id) => agent.team?.includes(id)) ? [DELEGATION] : []
    for (const id of asked.filter((a) => agent.peers?.includes(a))) {
      const peer = peers.describe(id)
      if (!peer) return yield* Effect.fail(new InvalidRun({ reason: `unknown peer ${id}` }))
      questions.push({ ...DELEGATION, classification: peer.classification, capability: peer.capability })
    }
    let decision: PolicyDecision = "allow"
    for (const question of questions) {
      const answer = yield* policy.decide({
        agent: { ...agent, capabilities: [...agentCapabilities(agent), question.capability] },
        tool: question,
        descriptorHash: descriptorHash(question),
        amount: 0,
        amountCap: { capped: true, cap: 0 },
        budgetRemainingPct: r.budgetRemainingPct,
        depth: r.depth
      })
      if (answer !== "allow") decision = answer
    }
    const tasks = r.tasks.map((t) => ({ ...t, ...(agent.peers?.includes(t.agent) ? { peer: true } : {}) }))
    yield* record({ kind: "delegation", step: r.step, tasks, decision })
    return decision
  }
)

/** The run's agent may ask this peer: it names it, is the version the run started with, and serves this tenant. */
const ownPeer = (r: { agentId: string; tenant: string; peer: string; pinned?: Pinned | undefined }) =>
  Effect.gen(function*() {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, peer: r.peer })
    yield* holdTo(r.agentId, r.pinned)
    yield* ownTenant(r.tenant)
    const registry = yield* Registry
    const agent = yield* registry.agent(r.agentId)
    const peers = yield* Peers
    const described = peers.describe(r.peer)
    if (!agent.peers?.includes(r.peer) || !described) {
      return yield* Effect.fail(new InvalidRun({ reason: `${r.peer} is not a peer of this agent` }))
    }
    return { peers, described }
  })

interface PeerCall {
  agentId: string
  tenant: string
  peer: string
  pinned?: Pinned | undefined
}

/** Sending the same message again gives the same task, so this may be retried. */
export const peerSend = Effect.fn("arc.peerSend")(
  function*(r: PeerCall & { messageId: string; task: string; hops: number; maxTokens?: number | undefined }) {
    const { described, peers } = yield* ownPeer(r)
    const sent = yield* peers.send({
      peer: r.peer,
      messageId: r.messageId,
      task: r.task,
      hops: r.hops,
      maxTokens: r.maxTokens
    }).pipe(
      Effect.map((task) => ({ task })),
      Effect.catch((e) => e.busy ? Effect.succeed({ task: undefined }) : Effect.fail(e))
    )
    return { ...sent, timeoutMs: described.timeoutMs }
  }
)

// Following and stopping a task asked before are not held to the agent as it was: a change to it while the run waits
// must not leave the peer at work with no one to read or stop it.
export const peerGet = Effect.fn("arc.peerGet")(function*(r: { tenant: string; peer: string; taskId: string }) {
  yield* ownTenant(r.tenant)
  return yield* (yield* Peers).get(r.peer, r.taskId)
})

export const peerCancel = Effect.fn("arc.peerCancel")(function*(r: { tenant: string; peer: string; taskId: string }) {
  yield* ownTenant(r.tenant)
  return yield* (yield* Peers).cancel(r.peer, r.taskId)
})

/** What a peer answered, or that we gave up on it, in the run's record. */
export const peerEnded = Effect.fn("arc.peerEnded")(
  function*(r: {
    step: number
    peer: string
    call: string
    taskId: string
    status: string
    output?: Record<string, unknown> | undefined
  }) {
    yield* captureContent({ "arc.content.tool.result": r.output })
    yield* record({
      kind: "peer",
      step: r.step,
      peer: r.peer,
      call: r.call,
      taskId: r.taskId,
      status: r.status,
      ...(r.output ? { output: recordedObject(r.output) } : {})
    })
  }
)

/** Whole, as a declaration in code may say any number: never one that the control API would refuse. */
const waits = (waitMs: number | undefined) => optional("waitMs", waitMs === undefined ? undefined : Math.ceil(waitMs))

export const requestApproval = Effect.fn("arc.requestApproval")(
  function*(r: {
    approvalId: string
    runId: string
    tenant: string
    requester: string
    agentId: string
    tool: string
    args: Args
    step?: number
    waitMs?: number
    pinned?: Pinned | undefined
  }) {
    yield* Effect.annotateCurrentSpan({
      runId: r.runId,
      tenant: r.tenant,
      agentId: r.agentId,
      tool: r.tool,
      approvalId: r.approvalId
    })
    yield* holdTo(r.agentId, r.pinned)
    const registry = yield* Registry
    const reporter = yield* Reporter
    const notifier = yield* Notifier
    const { descriptor } = yield* registry.tool(r.agentId, r.tool)
    yield* checkArgs(descriptor, r.args)
    const amount = yield* amountOf(r.tool, r.args, descriptor.amountField)
    yield* captureContent({ "arc.content.tool.arguments": r.args })
    const request: ApprovalRecord = {
      id: r.approvalId,
      runId: r.runId,
      tenant: r.tenant,
      requester: r.requester,
      agentId: r.agentId,
      tool: r.tool,
      toolDescription: descriptor.description,
      amount,
      summary: summaryOf(r.args, descriptor.summaryFields),
      ...waits(r.waitMs)
    }
    // Recorded before anyone is asked, so what they approve can be read.
    yield* record({
      kind: "approval",
      ...optional("step", r.step),
      approvalId: r.approvalId,
      tool: r.tool,
      args: recordedObject(r.args),
      amount
    })
    yield* reporter.approval(request)
    yield* notifier.requested(request)
  }
)

/** A short code of ours (`timeout`, `refused`) is kept; the text of an error is not, as it can quote a credential. */
const toolProblem = (cause: unknown) =>
  typeof cause === "string" && /^[a-z_]{1,40}$/.test(cause)
    ? `the tool call failed: ${cause.replaceAll("_", " ")}`
    : "the tool call failed"

/** The last gate: policy is checked again here, so no tool runs without an allow (or a granted approval). */
export const callTool = Effect.fn("arc.callTool")(
  function*(r: {
    agentId: string
    tool: string
    args: Args
    runId: string
    tenant: string
    idempotencyKey: string
    jobId?: string | undefined
    /** A member's lead: the writes of a team are done once across its runs. */
    taskId?: string | undefined
    approved: boolean
    budgetRemainingPct: number
    step?: number
    pinned?: Pinned | undefined
    /** A trial writes nothing: the workflow never calls a write in one, and this gate refuses it as well. */
    trial?: boolean | undefined
    /** A test calls nothing: the workflow answers its calls from the recording, and this gate refuses any call too. */
    replaying?: boolean | undefined
    depth?: number | undefined
  }): Effect.fn.Return<
    Record<string, unknown>,
    | PolicyViolation
    | ToolFailed
    | InvalidArgs
    | RegistryError
    | DefinitionChanged
    | ServedElsewhere
    | PolicyUnavailable
    | RecordFailed
    | WrongTenant,
    Registry | Policy | Limits | ServedTenant | Recorder
  > {
    // Audit entries carry ids only. Spans also carry the content, unless TELEMETRY_CONTENT=off.
    yield* Effect.annotateCurrentSpan({
      runId: r.runId,
      tenant: r.tenant,
      agentId: r.agentId,
      tool: r.tool,
      approved: r.approved,
      idempotencyKey: r.idempotencyKey
    })
    yield* holdTo(r.agentId, r.pinned)
    const registry = yield* Registry
    const policy = yield* Policy
    const { impl } = yield* registry.tool(r.agentId, r.tool)
    if (impl.here && !(yield* impl.here)) return yield* Effect.fail(new ServedElsewhere({ tool: r.tool }))
    const req = yield* policyRequest(r.agentId, r.tool, r.args, r.budgetRemainingPct, r.tenant, r.depth)
    const allowed = !r.replaying && !(r.trial && req.tool.sideEffect === "write") &&
      (yield* policy.isAllowed(req, r.approved))
    const at = optional("step", r.step)
    if (!allowed) {
      yield* record({ kind: "policy", ...at, tool: r.tool, args: recordedObject(r.args), decision: "deny" })
      yield* Effect.logWarning("tool call denied at the last gate")
      return yield* Effect.fail(new PolicyViolation({ tool: r.tool }))
    }
    // Hashes always, so a copy can be checked even where content capture is off.
    yield* Effect.annotateCurrentSpan({
      "arc.tool.side_effect": req.tool.sideEffect,
      "arc.tool.args_hash": canonicalHash(r.args)
    })
    yield* captureContent({ "arc.content.tool.arguments": r.args })
    // Recorded before the call: nothing is done that does not show.
    yield* record({
      kind: "tool_call",
      ...at,
      tool: r.tool,
      args: recordedObject(r.args),
      sideEffect: req.tool.sideEffect,
      approved: r.approved,
      idempotencyKey: r.idempotencyKey
    })
    const started = yield* Clock.currentTimeMillis
    const outcome = (o: { ok: true; result: Record<string, unknown> } | { ok: false; problem: string }) =>
      Effect.flatMap(
        Clock.currentTimeMillis,
        (now) => record({ kind: "tool_result", ...at, tool: r.tool, durationMs: now - started, ...o })
      )
    const result = yield* impl(r.args, {
      runId: r.runId,
      taskId: r.taskId ?? r.runId,
      tenant: r.tenant,
      idempotencyKey: r.idempotencyKey,
      ...(r.jobId ? { jobId: r.jobId } : {})
    }).pipe(Effect.tapError((e) => outcome({ ok: false, problem: toolProblem(e.cause) })))
    yield* Effect.annotateCurrentSpan({ "arc.tool.result_hash": canonicalHash(result) })
    yield* captureContent({ "arc.content.tool.result": result })
    yield* outcome({ ok: true, result: recordedObject(result) })
    return result
  }
)

export const describeTool = Effect.fn("arc.describeTool")(
  function*(r: { agentId: string; tool: string; args: Args; pinned?: Pinned | undefined }) {
    yield* holdTo(r.agentId, r.pinned)
    const registry = yield* Registry
    const { descriptor } = yield* registry.tool(r.agentId, r.tool)
    yield* checkArgs(descriptor, r.args)
    return { sideEffect: descriptor.sideEffect, summary: summaryOf(r.args, descriptor.summaryFields) }
  }
)

/**
 * A trial reached a write: the call it would have made is recorded instead, so the builder sees what would have been
 * written. Its arguments are checked as a real call's are.
 */
export const holdWrite = Effect.fn("arc.holdWrite")(
  function*(r: { agentId: string; tool: string; args: Args; step?: number; pinned?: Pinned | undefined }) {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, tool: r.tool })
    yield* holdTo(r.agentId, r.pinned)
    const registry = yield* Registry
    const { descriptor } = yield* registry.tool(r.agentId, r.tool)
    yield* checkArgs(descriptor, r.args)
    yield* captureContent({ "arc.content.tool.arguments": r.args })
    yield* record({ kind: "would_write", ...optional("step", r.step), tool: r.tool, args: recordedObject(r.args) })
  }
)

/**
 * A test's call, answered from its recording: recorded as a call that was made (marked `replayed`) with the recorded
 * answer, and nothing is called. The arguments are checked as a real call's are. The answer comes back as data, a
 * recorded failure included, so it is not retried.
 */
export const replayTool = Effect.fn("arc.replayTool")(
  function*(r: {
    agentId: string
    tool: string
    args: Args
    idempotencyKey: string
    approved: boolean
    step?: number
    pinned?: Pinned | undefined
    answer: RecordedCall
  }) {
    yield* Effect.annotateCurrentSpan({ agentId: r.agentId, tool: r.tool, replayed: true })
    yield* holdTo(r.agentId, r.pinned)
    const registry = yield* Registry
    const { descriptor } = yield* registry.tool(r.agentId, r.tool)
    yield* checkArgs(descriptor, r.args)
    const at = optional("step", r.step)
    yield* record({
      kind: "tool_call",
      ...at,
      tool: r.tool,
      args: recordedObject(r.args),
      sideEffect: descriptor.sideEffect,
      approved: r.approved,
      idempotencyKey: r.idempotencyKey,
      replayed: true
    })
    const answer = r.answer
    yield* record(
      answer.ok
        ? { kind: "tool_result", ...at, tool: r.tool, durationMs: 0, ok: true, result: answer.result }
        : { kind: "tool_result", ...at, tool: r.tool, durationMs: 0, ok: false, problem: answer.problem }
    )
    return answer.ok ? { ok: true as const, result: answer.result } : { ok: false as const }
  }
)

/** A test needed what its recording does not have: what it was, so the test can say why it failed. */
export const notRecorded = Effect.fn("arc.notRecorded")(
  function*(r: { what: "call" | "reply" | "approval"; tool: string; args: Args; step?: number }) {
    yield* record({
      kind: "not_recorded",
      ...optional("step", r.step),
      what: r.what,
      tool: r.tool,
      args: recordedObject(r.args)
    })
  }
)

/** One thing said in a conversation, as the workflow sends or receives it. */
export const say = Effect.fn("arc.say")(
  function*(r: { step: number; from: "user" | "agent"; text: string; by?: string; waitMs?: number }) {
    yield* captureContent({ "arc.content.message": r.text })
    yield* record({
      kind: "message",
      step: r.step,
      from: r.from,
      text: r.text,
      ...optional("by", r.by),
      ...waits(r.waitMs)
    })
  }
)

export const report = Effect.fn("arc.report")(function*(u: RunUpdate) {
  yield* Effect.logInfo("run status").pipe(
    Effect.annotateLogs({ runId: u.runId, tenant: u.tenant, agentId: u.agentId, status: u.status })
  )
  return yield* (yield* Reporter).run(u)
})
/** The run says it begins, and asks whether it may: a tenant or a job may have only so many runs at work at once. */
export const takeTurn = Effect.fn("arc.takeTurn")(function*(u: RunUpdate) {
  const granted = yield* (yield* Reporter).turn(u)
  yield* Effect.logInfo(granted ? "run status" : "run waits for its turn").pipe(
    Effect.annotateLogs({ runId: u.runId, tenant: u.tenant, agentId: u.agentId, status: granted ? u.status : "queued" })
  )
  return granted
})
/** Logged before it is stored, so the log stream has the entry even when the store cannot be reached. */
export const audit = Effect.fn("arc.audit")(function*(e: AuditRecord) {
  yield* Effect.annotateCurrentSpan({ "arc.audit.step": e.step, "arc.audit.outcome": e.outcome })
  yield* Effect.logInfo("audit").pipe(Effect.annotateLogs({ runId: e.runId, step: e.step, outcome: e.outcome }))
  return yield* (yield* Reporter).audit(e)
})

export type { RunInput }
