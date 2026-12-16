import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  defineSignal,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  workflowInfo
} from "@temporalio/workflow"
import type { RuntimeActivities } from "./activities"
import { recordedAnswer, recordedDecision } from "./replay"
import { acceptDecision, type ApprovalDecisionSignal, ASK_TOOL, type MessageSignal } from "./signals"
import type { Pinned, RunInput, RunOutcome, RunResult, RunUpdate, StepRecord } from "./types"

export const approvalSignal = defineSignal<[ApprovalDecisionSignal]>("approval")
export const killSignal = defineSignal("kill")
export const messageSignal = defineSignal<[MessageSignal]>("message")

// Short bounded retries; exhausting them is handled below, never retried forever.
const act = proxyActivities<RuntimeActivities>({
  startToCloseTimeout: "5 seconds",
  retry: {
    initialInterval: "50 milliseconds",
    backoffCoefficient: 1,
    maximumAttempts: 3,
    nonRetryableErrorTypes: ["PolicyViolation"]
  }
})

// A write its system cannot tell from a repeat: one attempt, and a lost answer goes to a person.
const once = proxyActivities<Pick<RuntimeActivities, "callTool">>({
  startToCloseTimeout: "5 seconds",
  retry: { maximumAttempts: 1 }
})

// Model calls are slow and cost money: a longer timeout and a gentler backoff, and a refusal or invalid output is never retried.
const think = proxyActivities<Pick<RuntimeActivities, "nextStep">>({
  startToCloseTimeout: "2 minutes",
  retry: {
    initialInterval: "1 second",
    backoffCoefficient: 2,
    maximumAttempts: 3,
    nonRetryableErrorTypes: ["BrainFailedFatal"]
  }
})

const failureOf = (e: unknown) =>
  e instanceof ActivityFailure && e.cause instanceof ApplicationFailure ? e.cause : undefined
const definitionsChanged = (e: unknown) => failureOf(e)?.type === "DefinitionChanged"
const recordFailed = (e: unknown) => failureOf(e)?.type === "RecordFailed"

/** How long a conversation waits for the person when its agent does not say. */
const INPUT_TIMEOUT_MS = 30 * 60_000

/** Cancellation and changed definitions must reach the outer handler; other failures are handled where they happen. */
function rethrowFinal(e: unknown): void {
  if (isCancellation(e) || definitionsChanged(e)) throw e
}

/** Does the worker serve exactly what the release names: the agent's spec and every API version? */
function serves(
  agent: { specHash?: string | undefined; integrations?: Readonly<Record<string, string>> | undefined },
  release: NonNullable<RunInput["release"]>
): boolean {
  const wanted = Object.entries(release.integrations ?? {})
  const found = agent.integrations ?? {}
  return release.agent === agent.specHash && wanted.length === Object.keys(found).length &&
    wanted.every(([id, version]) => found[id] === version)
}

/** The one workflow every agent runs. Use cases declare tools and a brain; they do not write workflows. */
export async function agentRun(input: RunInput): Promise<RunResult> {
  const runId = workflowInfo().workflowId
  const startedAt = new Date(workflowInfo().startTime).toISOString()
  let decision: ApprovalDecisionSignal | undefined
  let pendingApprovalId: string | undefined // the request a decision may answer; anything else is ignored
  let killed = false
  // The question now waiting for the person, and their answer to it.
  const turn: { step?: number | undefined; reply?: MessageSignal | undefined } = {}
  setHandler(messageSignal, (m) => {
    if (m.step === turn.step && turn.reply === undefined) turn.reply = m
  })
  // Read through a function: the signal handler sets it between awaits, which narrowing cannot see.
  const answer = (): MessageSignal | undefined => turn.reply
  setHandler(approvalSignal, (d) => {
    decision = acceptDecision(pendingApprovalId, decision, d)
  })
  const decidedNow = (): ApprovalDecisionSignal | undefined => decision
  setHandler(killSignal, () => {
    killed = true
  })

  // A test answers from its recording and is a trial too. Both come only with new input, so runs under way replay as before.
  const replay = input.replay
  const trial = input.trial !== undefined || replay !== undefined
  /** How often each call has been answered from the recording. */
  const seen = new Map<string, number>()
  let replies = 0

  const agent = await act.startRun(input) // validates the input with Effect Schema, in an activity
  const tools = new Map(agent.tools.map((t) => [t.name, t]))
  // Runs begun before pinning replay as they did: no pin and no extra audit entry.
  const pinning = patched("pin-versions")
  const pinned: Pinned | undefined = pinning && agent.specHash
    ? { spec: agent.specHash, integrations: agent.integrations }
    : undefined
  // Besides the agent's: the job it was started from and the APIs it reads.
  const others = pinning
    ? [
      ...(input.release ? [["release", input.release.id]] : []),
      ...(replay ? [["test", replay.test]] : []),
      ...(input.jobVersion ? [["job", input.jobVersion]] : []),
      ...Object.entries(agent.integrations ?? {}).map(([id, version]) => [`integration.${id}`, version])
    ] as Array<[string, string]>
    : []
  const summary: RunUpdate["summary"] = {
    ...(agent.specHash ? { spec: agent.specHash } : {}),
    ...Object.fromEntries(others)
  }
  const update = (status: RunUpdate["status"], outcome?: RunOutcome) =>
    act.report({
      runId,
      tenant: input.tenant,
      agentId: agent.id,
      requester: input.requester,
      status,
      outcome,
      startedAt,
      summary: { ...summary, ...(outcome ? { outcome } : {}) },
      ...(trial ? { trial: true } : {})
    })
  const audit = (step: string, outcome: string) => act.audit({ runId, step, outcome })
  const finish = async (status: RunOutcome, output?: RunResult["output"], step = "finish"): Promise<RunResult> => {
    await audit(step, status)
    // A conversation the person walked away from did not fail, and a trial that reached its first write did what one does.
    const stopped = status === "cancelled" || status === "input_timeout"
    const done = status === "succeeded" || status === "would_write"
    await update(done ? "succeeded" : stopped ? "cancelled" : "failed", status)
    return { status, output }
  }

  try {
    await update("running")
    if (agent.specHash) await audit("spec", agent.specHash)
    if (others.length > 0) await audit("versions", others.map(([name, version]) => `${name} ${version}`).join(" "))
    // Nothing is asked or called under anything but the admitted release. Only runs given one come this way, so those
    // under way replay as before.
    if (input.release && !serves(agent, input.release)) return await finish("parked", undefined, "release")
    // A trial tries the version the builder saw. Only trials come this way, so runs under way replay as before.
    if (input.trial?.agent && input.trial.agent !== agent.specHash) return await finish("parked", undefined, "version")
    const history: StepRecord[] = []
    const maxSteps = agent.limits.maxSteps
    const maxTokens = agent.limits.maxTotalTokens
    let tokensUsed = 0
    const maxRepairs = agent.limits.maxRepairs ?? 0
    let repairs = 0
    /** Records a mistake for the brain to fix on a later step. False when the run has no repairs left. */
    const repair = async (kind: string, record: StepRecord) => {
      if (repairs >= maxRepairs) return false
      repairs++
      history.push(record)
      await audit(`repair:${record.tool ?? "none"}`, kind) // ids and kinds only, never the message
      return true
    }

    for (let step = 0; step < maxSteps; step++) {
      if (killed) return await finish("cancelled")
      if (maxTokens !== undefined && tokensUsed >= maxTokens) {
        return await finish("budget_exceeded", undefined, "tokens")
      }
      const stepPct = Math.round((100 * (maxSteps - step)) / maxSteps)
      const budgetRemainingPct = maxTokens === undefined
        ? stepPct
        : Math.min(stepPct, Math.round((100 * (maxTokens - tokensUsed)) / maxTokens))

      let proposal
      try {
        proposal = await think.nextStep({
          agentId: agent.id,
          tenant: input.tenant,
          ...(input.jobId ? { jobId: input.jobId } : {}),
          input: input.input,
          step,
          history,
          pinned
        })
      } catch (e) {
        rethrowFinal(e)
        return await finish("parked", undefined, recordFailed(e) ? "record" : "brain")
      }
      if (proposal.usage) tokensUsed += proposal.usage.inputTokens + proposal.usage.outputTokens
      if (proposal.type === "finish") return await finish("succeeded", proposal.output)
      const note = proposal.note ? { note: proposal.note } : {}
      if (proposal.type === "ask") {
        // Only an agent declared as a conversation may wait for a person.
        if (!agent.conversation) return await finish("parked", undefined, "brain")
        if (replay) {
          // The person's replies come from the recording, in order.
          const text = replay.recording.replies[replies]
          await act.say({ step, from: "agent", text: proposal.message })
          if (text === undefined) {
            await act.notRecorded({ what: "reply", tool: ASK_TOOL, args: { message: proposal.message }, step })
            return await finish("unrecorded", undefined, "replay:reply")
          }
          replies++
          await act.say({ step, from: "user", text, by: "recording" })
          history.push({ tool: ASK_TOOL, args: { message: proposal.message }, ...note, result: { reply: text } })
          continue
        }
        turn.reply = undefined
        turn.step = step // before it is shown, so an answer can never arrive too early to count
        await act.say({ step, from: "agent", text: proposal.message })
        await update("waiting_input")
        const timeout = input.inputTimeoutMs ?? agent.limits.inputTimeoutMs ?? INPUT_TIMEOUT_MS
        await condition(() => answer() !== undefined || killed, timeout)
        const reply = answer()
        turn.step = undefined
        if (killed) return await finish("cancelled")
        if (reply === undefined) return await finish("input_timeout", undefined, "input")
        await act.say({ step, from: "user", text: reply.text, by: reply.by })
        await audit("message.received", reply.by)
        await update("running")
        history.push({ tool: ASK_TOOL, args: { message: proposal.message }, ...note, result: { reply: reply.text } })
        continue
      }
      if (proposal.type === "invalid") {
        const record = { tool: proposal.tool, args: {}, ...note, error: proposal.problem }
        if (await repair("invalid_answer", record)) continue
        return await finish("parked", undefined, "brain")
      }

      const tool = tools.get(proposal.tool)
      if (!tool) return await finish("denied", undefined, `unknown tool ${proposal.tool}`) // brains cannot invent tools

      // Policy decides; the brain only proposes. Unreachable policy means deny (fail closed).
      let verdict: "allow" | "deny" | "require_approval"
      try {
        verdict = await act.checkPolicy({
          tenant: input.tenant,
          agentId: agent.id,
          tool: tool.name,
          args: proposal.args,
          budgetRemainingPct,
          step,
          pinned
        })
      } catch (e) {
        rethrowFinal(e)
        if (recordFailed(e)) return await finish("parked", undefined, "record")
        // Arguments that do not fit the tool never reached policy, so the brain may correct them. A policy deny is final.
        const failure = failureOf(e)
        if (failure?.type === "InvalidArgs") {
          const record = { tool: tool.name, args: proposal.args, ...note, error: failure.message }
          if (await repair("invalid_args", record)) continue
        }
        verdict = "deny"
      }
      await audit(`policy:${tool.name}`, verdict)
      if (verdict === "deny") return await finish("denied", undefined, `policy:${tool.name}`)

      // A test calls nothing: a call is answered as recorded. A read the recording does not have ends the test; a write
      // it does not have is held, as in any trial.
      const recorded = replay ? recordedAnswer(replay.recording, seen, tool.name, proposal.args) : undefined
      if (replay && !recorded && tool.sideEffect !== "write") {
        await act.notRecorded({ what: "call", tool: tool.name, args: proposal.args, step })
        return await finish("unrecorded", undefined, `replay:${tool.name}`)
      }
      if (replay && recorded) {
        let approved = false
        if (verdict === "require_approval") {
          // Decided as it was: nobody is asked.
          const decided = recordedDecision(replay.recording, tool.name, proposal.args)
          if (decided === undefined) {
            await act.notRecorded({ what: "approval", tool: tool.name, args: proposal.args, step })
            return await finish("unrecorded", undefined, "replay:approval")
          }
          await audit("approval.replayed", decided ? "approved" : "rejected")
          if (!decided) return await finish("rejected", undefined, "approval")
          approved = true
        }
        let answered
        try {
          answered = await act.replayTool({
            agentId: agent.id,
            tool: tool.name,
            args: proposal.args,
            idempotencyKey: `${runId}:${step}:${tool.name}`,
            approved,
            step,
            pinned,
            answer: recorded
          })
        } catch (e) {
          rethrowFinal(e)
          return await finish("parked", undefined, recordFailed(e) ? "record" : `replay:${tool.name}`)
        }
        if (answered.ok) {
          await audit(`tool:${tool.name}`, "replayed")
          history.push({ tool: tool.name, args: proposal.args, ...note, result: answered.result })
          continue
        }
        // It failed when the run was recorded, so it fails again, and the run goes on as it would have.
        const record = { tool: tool.name, args: proposal.args, ...note, error: "the tool call failed" }
        if (tool.sideEffect !== "write" && await repair("tool_failed", record)) continue
        return await finish(tool.sideEffect === "write" ? "escalated" : "parked", undefined, `tool:${tool.name}`)
      }

      // A trial writes nothing: the call it would have made is recorded, and the run ends there. Policy has had its say,
      // so the builder sees whether it would be allowed or need an approval; nobody is asked to approve a trial.
      if (trial && tool.sideEffect === "write") {
        try {
          await act.holdWrite({ agentId: agent.id, tool: tool.name, args: proposal.args, step, pinned })
        } catch (e) {
          rethrowFinal(e)
          return await finish("parked", undefined, recordFailed(e) ? "record" : `trial:${tool.name}`)
        }
        return await finish("would_write", undefined, `trial:${tool.name}`)
      }

      let approved = false
      if (verdict === "require_approval" && !tool.atMostOnce && input.approvalWaivers?.includes(tool.name)) {
        // Waived by the manager's admission, for this tool only. Recorded, and the last gate still enforces every other rule.
        await audit("approval.waived", tool.name)
        approved = true
      } else if (verdict === "require_approval") {
        const described = await act.describeTool({ agentId: agent.id, tool: tool.name, args: proposal.args, pinned })
        Object.assign(summary, described.summary)
        const approvalId = `appr-${runId}-${step}`
        decision = undefined
        pendingApprovalId = approvalId
        await act.requestApproval({
          approvalId,
          runId,
          tenant: input.tenant,
          requester: input.requester,
          agentId: agent.id,
          tool: tool.name,
          args: proposal.args,
          step,
          pinned
        })
        await audit("approval.requested", tool.name)
        await update("waiting_approval")
        const timeout = input.approvalTimeoutMs ?? agent.limits.approvalTimeoutMs
        const answered = await condition(() => decision !== undefined || killed, timeout)
        pendingApprovalId = undefined // from here on, a signal for this request is stale
        if (killed) return await finish("cancelled")
        // Read through a function: the signal handler set it while we waited, which narrowing cannot see.
        // Once set it stays set (acceptDecision keeps the first), so `answered` implies a decision; checking both fails closed.
        const decided = decidedNow()
        if (!answered || decided === undefined) return await finish("approval_timeout", undefined, "approval") // never act on timeout
        if (!decided.approved) return await finish("rejected", undefined, "approval")
        await audit("approval.granted", decided.approver)
        approved = true
        decision = undefined // a decision covers one call only
        await update("running")
      }

      try {
        // The key is stable across retries and worker crashes, so a repeated write is the same write.
        const result = await (tool.atMostOnce ? once : act).callTool({
          agentId: agent.id,
          tool: tool.name,
          args: proposal.args,
          runId,
          tenant: input.tenant,
          idempotencyKey: `${runId}:${step}:${tool.name}`,
          ...(input.jobId ? { jobId: input.jobId } : {}),
          approved,
          budgetRemainingPct,
          step,
          pinned,
          ...(trial ? { trial: true } : {}),
          ...(replay ? { replaying: true } : {})
        })
        await audit(`tool:${tool.name}`, "ok")
        history.push({ tool: tool.name, args: proposal.args, ...note, result })
      } catch (e) {
        if (isCancellation(e)) throw e
        // A write may have happened on an earlier attempt, so a person looks at it.
        if (definitionsChanged(e)) {
          return await finish(tool.sideEffect === "write" ? "escalated" : "parked", undefined, "definitions_changed")
        }
        // What could not be recorded is not carried on with. A write may have happened, so a person looks at it.
        if (recordFailed(e)) {
          return await finish(tool.sideEffect === "write" ? "escalated" : "parked", undefined, "record")
        }
        // The last gate said no.
        if (failureOf(e)?.type === "PolicyViolation") return await finish("denied", undefined, `tool:${tool.name}`)
        // Bounded retries exhausted. A write may or may not have happened, so it goes to a human queue and is never
        // retried by the brain. A failed read can be reported back; without repairs left it parks the run.
        const record = { tool: tool.name, args: proposal.args, ...note, error: "the tool call failed" }
        if (tool.sideEffect !== "write" && await repair("tool_failed", record)) continue
        return await finish(tool.sideEffect === "write" ? "escalated" : "parked", undefined, `tool:${tool.name}`)
      }
    }
    return await finish("step_limit")
  } catch (e) {
    if (isCancellation(e)) {
      await CancellationScope.nonCancellable(() => audit("finish", "cancelled"))
      return { status: "cancelled" }
    }
    // Nothing was done under the new definitions; the run stops where it was.
    if (definitionsChanged(e)) return await finish("parked", undefined, "definitions_changed")
    // Something said, or an approval asked for, could not be recorded: the run stops and says so, rather than failing
    // with its status left as it was.
    if (recordFailed(e)) return await finish("parked", undefined, "record")
    throw e
  }
}
