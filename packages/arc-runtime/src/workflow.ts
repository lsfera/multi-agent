import type { ReadCard, ReadCardResult, TriedOperation, TryOperation } from "@agent-platform/contracts"
import {
  ActivityFailure,
  type ActivityOptions,
  ApplicationFailure,
  CancellationScope,
  condition,
  defineSignal,
  executeChild,
  isCancellation,
  patched,
  proxyActivities,
  setHandler,
  sleep,
  workflowInfo
} from "@temporalio/workflow"
import type { RuntimeActivities } from "./activities"
import { recordedAnswer, recordedDecision } from "./replay"
import {
  acceptDecision,
  type ApprovalDecisionSignal,
  approvalIdOf,
  ASK_TOOL,
  DELEGATE_TOOL,
  MAX_MEMBER_RUNS,
  type MessageSignal
} from "./signals"
import type { Pinned, RunInput, RunOutcome, RunResult, RunUpdate, StepRecord } from "./types"
import { serves, servesTeam } from "./versions"

export const approvalSignal = defineSignal<[ApprovalDecisionSignal]>("approval")
export const killSignal = defineSignal("kill")
export const messageSignal = defineSignal<[MessageSignal]>("message")
/** A place is free: a run that waits for its turn asks again. */
export const turnSignal = defineSignal("turn")

/**
 * A tool call's. A tool that fails is asked three times, soon after one another: the worker counts (`atTry`,
 * activities.ts). The other tries are for a call that was lost, and for a control API that is away: the worker then says
 * how long to wait, some two minutes in all, so that it costs a run time and not its life. Running out is handled below.
 */
const TOOL_TRIES: NonNullable<ActivityOptions["retry"]> = {
  initialInterval: "50 milliseconds",
  backoffCoefficient: 1,
  maximumAttempts: 10,
  nonRetryableErrorTypes: ["PolicyViolation"]
}

/**
 * The steps of a run, each with its own time and retries. `allowEagerDispatch`: Temporal may hand a step straight back to
 * the worker that asks for it, which saves a round trip. Without it any worker of the queue may take the step.
 */
const steps = (allowEagerDispatch: boolean) => {
  const act = proxyActivities<Pick<RuntimeActivities, "callTool">>({
    allowEagerDispatch,
    startToCloseTimeout: "5 seconds",
    retry: TOOL_TRIES
  })

  // What needs the control API and nothing else: how the run stands, its record, the questions to policy (the tenant's
  // cap is read there) and to a person. It outlasts an API that restarts, about three minutes, as a run that ended at the
  // first try refused would be lost with every deployment. How often a call is tried is no part of a history, so runs
  // under way replay as before.
  const tell = proxyActivities<
    Omit<RuntimeActivities, "callTool" | "nextStep" | "peerSend" | "peerGet" | "peerCancel">
  >({
    allowEagerDispatch,
    startToCloseTimeout: "5 seconds",
    retry: {
      initialInterval: "500 milliseconds",
      backoffCoefficient: 2,
      maximumInterval: "30 seconds",
      maximumAttempts: 12,
      nonRetryableErrorTypes: ["PolicyViolation"]
    }
  })

  // A write its system cannot tell from a repeat: one attempt, and a lost answer goes to a person.
  const once = proxyActivities<Pick<RuntimeActivities, "callTool">>({
    allowEagerDispatch,
    startToCloseTimeout: "5 seconds",
    retry: { maximumAttempts: 1 }
  })

  // A read that says it is slower than the usual: the same retries, with its own time and a second to report in.
  const slow = (timeoutMs: number) =>
    proxyActivities<Pick<RuntimeActivities, "callTool">>({
      allowEagerDispatch,
      startToCloseTimeout: timeoutMs + 1000,
      retry: TOOL_TRIES
    })

  // Asking a peer. Sent once: not every peer knows a repeat from a new request, so a lost answer goes to a person.
  const peerOnce = proxyActivities<Pick<RuntimeActivities, "peerSend">>({
    allowEagerDispatch,
    startToCloseTimeout: "1 minute",
    retry: { maximumAttempts: 1 }
  })

  // Reading and stopping its task can be repeated.
  const peers = proxyActivities<Pick<RuntimeActivities, "peerGet" | "peerCancel">>({
    allowEagerDispatch,
    startToCloseTimeout: "30 seconds",
    retry: {
      initialInterval: "1 second",
      backoffCoefficient: 2,
      maximumAttempts: 3,
      nonRetryableErrorTypes: ["PolicyViolation"]
    }
  })

  // Model calls are slow and cost money: a longer timeout and a gentler backoff, and a refusal or invalid output is never retried.
  // The worker says every 10 s that a call is still going. Without a sign for 30 s the call is lost, with its worker or on
  // its way to one that was stopping, and another worker makes it. A machine that is lost can cost one call several tries:
  // until Temporal notices, it hands steps to that machine's worker. So these are more than a model that fails gets, which
  // is three (`atTry`, activities.ts).
  const think = proxyActivities<Pick<RuntimeActivities, "nextStep">>({
    allowEagerDispatch,
    startToCloseTimeout: "2 minutes",
    heartbeatTimeout: "30 seconds",
    retry: {
      initialInterval: "1 second",
      backoffCoefficient: 2,
      maximumAttempts: 6,
      nonRetryableErrorTypes: ["BrainFailedFatal"]
    }
  })

  return { act, tell, once, slow, peerOnce, peers, think }
}
type Steps = ReturnType<typeof steps>

const near = steps(true)
/** For a step the worker that asks for it cannot do: it would be handed to that worker again. */
const anywhere = steps(false)
const { peers, tell } = near

const failureOf = (e: unknown) =>
  e instanceof ActivityFailure && e.cause instanceof ApplicationFailure ? e.cause : undefined
const definitionsChanged = (e: unknown) => failureOf(e)?.type === "DefinitionChanged"
/** The worker that was asked cannot do this step, and has done nothing of it: another one may. */
const forAnotherWorker = (e: unknown) => definitionsChanged(e) || failureOf(e)?.type === "ServedElsewhere"
const recordFailed = (e: unknown) => failureOf(e)?.type === "RecordFailed"

/**
 * How a step looks for a worker with its run's versions, or on a host whose tool server is up. Which worker takes a try is
 * chance, so the first ones follow each other at once: where one worker in two will do they nearly always find it, and a
 * wait costs a second at least, as Temporal's timers are no finer. Then one every 2 s for a minute, for a worker that is
 * about to have it. With one worker in three that has it, all of them miss it less than once in 100,000 times.
 */
const OTHER_VERSION_AT_ONCE = 6
const OTHER_VERSION_WAIT_MS = 2_000
const OTHER_VERSION_MS = 60_000

/** How long a conversation waits for the person when its agent does not say. */
const INPUT_TIMEOUT_MS = 30 * 60_000

/** Cancellation and changed definitions must reach the outer handler; other failures are handled where they happen. */
function rethrowFinal(e: unknown): void {
  if (isCancellation(e) || definitionsChanged(e)) throw e
}

/**
 * How long a run that waits for its turn goes before it asks again by itself: twice as long each time, up to an hour. It
 * is told when its turn has come, so this is only for a telling that was lost, and a long wait must not fill its history.
 */
const TURN_WAIT_MS = 30_000
const TURN_WAIT_MAX_MS = 60 * 60_000

/** Characters of a delegation's results the lead is shown, and of each task it gave. */
const RESULTS_ROOM = 4_500
const TASK_SHOWN = 120

const cut = (text: string, most: number) => text.length <= most ? text : `${text.slice(0, most)}…`

/**
 * How long before a peer's task is read again: twice as long each time, up to 5 minutes, or a hundredth of its time
 * when that is more, so that a long wait does not fill the run's history.
 */
const PEER_POLL_MS = 1_000
const pollMax = (timeoutMs: number) => Math.max(5 * 60_000, Math.ceil(timeoutMs / 100))

/** How a run can fail having done nothing it did not say. */
const STOPPED_SHORT = ["parked", "step_limit", "budget_exceeded", "approval_timeout", "input_timeout"] as const

/** A peer's state as the outcome of a member run. Anything it could not finish may have changed something over there. */
const peerStatus = (state: string, status: string): RunOutcome =>
  state === "completed"
    ? "succeeded"
    : state === "rejected"
    ? status === "denied" ? "denied" : "rejected" // a policy said no, or a person did
    : state === "canceled"
    ? "cancelled"
    : STOPPED_SHORT.find((s) => s === status) ?? "escalated"

/**
 * A peer's task, for the audit, which the log and a span repeat. Its id is the peer's own text, and those hold ids and
 * amounts only: it is named when it looks like one, and not like an address (`//`). The run's record keeps content: it
 * is written when the task has ended or the run is stopped, with the id whatever it is.
 */
const peerTask = (id: string) =>
  /^(?!.*\/\/)[A-Za-z0-9][A-Za-z0-9._:~/-]{0,127}$/.test(id)
    ? `task ${id}`
    : "task with an id that is not named here (the run's record has it once it has ended)"

/** A member's output, or the start of it when it is longer than its share. */
const fitted = (output: Record<string, unknown>, room: number) => {
  const text = JSON.stringify(output)
  return text.length <= room ? output : { cut: cut(text, room) }
}

/**
 * A person's test call of one read of a saved API. It is no run: a single step of a worker of the tenant, which alone
 * reaches the tenant's systems and has its keys. Made once, as somebody waits for it and can ask again.
 */
export async function tryOperation(call: TryOperation): Promise<TriedOperation> {
  const worker = proxyActivities<Pick<RuntimeActivities, "tryOperation">>({
    startToCloseTimeout: "15 seconds",
    retry: { maximumAttempts: 1 }
  })
  return worker.tryOperation(call)
}

/**
 * The reading of the card of an agent elsewhere, for a person who is about to add it. No run either, and no task is sent:
 * a single step of a worker of the tenant, which has its keys and keeps to where it may go. Made once, as a test call is.
 */
export async function readCard(call: ReadCard): Promise<ReadCardResult> {
  const worker = proxyActivities<Pick<RuntimeActivities, "readCard">>({
    startToCloseTimeout: "15 seconds",
    retry: { maximumAttempts: 1 }
  })
  return worker.readCard(call)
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
    decision = acceptDecision(pendingApprovalId, decision, d, input.tenant)
  })
  const decidedNow = (): ApprovalDecisionSignal | undefined => decision
  setHandler(killSignal, () => {
    killed = true
  })
  let called = false // told that a place is free, and not yet asked again
  setHandler(turnSignal, () => {
    called = true
  })
  const calledNow = (): boolean => called

  // A test answers from its recording and is a trial too. Both come only with new input, so runs under way replay as before.
  const replay = input.replay
  const trial = input.trial !== undefined || replay !== undefined
  /** How often each call has been answered from the recording. */
  const seen = new Map<string, number>()
  let replies = 0
  // Only a member's run has a parent. It is deeper in policy's eyes, and tells its lead what it spent. So is one
  // another agent called for: by the calls that led to it.
  const parent = input.parent
  const depth = parent ? { depth: parent.depth } : input.hops ? { depth: input.hops + 1 } : {}
  let tokensUsed = 0
  /** Member runs a lead has started. */
  let members = 0

  /**
   * An activity that is held to a version of the agent, on whichever worker has it. A worker that has another one says so
   * before it does anything, so the activity is asked for again: another worker may take it, or that one catch up. The same
   * for a tool call that a worker on another host has to make. Runs that gave up at once under the earlier workflow replay
   * as they did.
   */
  let on = near // from the first miss on, anywhere: the worker that has the workflow is not one that has the version
  const held = async <A>(activity: (on: Steps) => Promise<A>): Promise<A> => {
    for (let tries = 1, waited = 0;; tries++) {
      try {
        return await activity(on)
      } catch (e) {
        if (!forAnotherWorker(e) || waited >= OTHER_VERSION_MS || killed || !patched("other-version")) throw e
      }
      on = anywhere
      if (tries < OTHER_VERSION_AT_ONCE) continue
      await condition(() => killed, OTHER_VERSION_WAIT_MS)
      waited += OTHER_VERSION_WAIT_MS
    }
  }

  // Validates the input with Effect Schema, in an activity. When no worker has what the run was started for, whichever
  // there is reports it, and it is parked or fails below.
  const agent = await held((on) => on.tell.startRun(input, { onlyIfExpected: true })).catch((e: unknown) => {
    if (!definitionsChanged(e)) throw e
    return tell.startRun(input)
  })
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
  const reportOf = (status: RunUpdate["status"], outcome?: RunOutcome): RunUpdate => ({
    runId,
    tenant: input.tenant,
    agentId: agent.id,
    requester: input.requester,
    status,
    outcome,
    startedAt,
    summary: { ...summary, ...(outcome ? { outcome } : {}) },
    ...(trial ? { trial: true } : {}),
    ...(parent ? { parent: parent.runId } : {})
  })
  const update = (status: RunUpdate["status"], outcome?: RunOutcome) => tell.report(reportOf(status, outcome))
  const audit = (step: string, outcome: string) => tell.audit({ runId, step, outcome })
  const end = async (status: RunOutcome, output?: RunResult["output"], step = "finish"): Promise<RunResult> => {
    await tell.audit({ runId, step, outcome: status })
    // A conversation the person walked away from did not fail, and a trial that reached its first write did what one does.
    const stopped = status === "cancelled" || status === "input_timeout"
    const done = status === "succeeded" || status === "would_write"
    await update(done ? "succeeded" : stopped ? "cancelled" : "failed", status)
    return { status, output, ...(parent ? { tokens: tokensUsed } : {}) }
  }
  // A member says how it ended even while its lead is being stopped: a doubtful write must still reach a person.
  const finish: typeof end = (...args) => parent ? CancellationScope.nonCancellable(() => end(...args)) : end(...args)

  /** No worker with the run's versions was found, and nothing was done under another. Or it was stopped meanwhile. */
  const otherVersion = () =>
    finish(killed && patched("other-version") ? "cancelled" : "parked", undefined, "definitions_changed")

  /**
   * Waits until the run may start: its tenant and its job may have only so many runs at work at once. False when it was
   * stopped while it waited. It never starts without a yes, so while it waits an API that is away only makes it wait on.
   */
  const waitForTurn = async (): Promise<boolean> => {
    if (await tell.takeTurn(reportOf("running"))) return true
    let granted = false
    for (let wait = TURN_WAIT_MS; !granted; wait = Math.min(wait * 2, TURN_WAIT_MAX_MS)) {
      await condition(() => calledNow() || killed, wait)
      if (killed) return false
      called = false // before asking, so that a call that arrives meanwhile counts
      try {
        granted = await tell.takeTurn(reportOf("running"))
      } catch (e) {
        if (isCancellation(e)) throw e
      }
    }
    await audit("turn", "granted after a wait")
    return true
  }

  /**
   * One task for a peer, to its end. Whatever leaves it unknown whether the peer acted ends it `escalated`; a run being
   * stopped tells the peer to stop.
   */
  const askPeer = async (
    t: { agent: string; task: string; runId: string },
    step: number,
    share: number | undefined
  ) => {
    const call = { agentId: agent.id, tenant: input.tenant, peer: t.agent, pinned }
    const ended = async (taskId: string, status: RunOutcome, output?: Record<string, unknown>) => {
      try {
        await tell.peerEnded({ step, peer: t.agent, call: t.runId, taskId, status, output })
      } catch (e) {
        if (isCancellation(e)) throw e
        // The peer may have acted and it could not be written down: a person looks.
        return { ...t, status: "escalated" as const, output: undefined, tokens: 0 }
      }
      return { ...t, status, output, tokens: 0 }
    }
    const send = () =>
      // Not interrupted by a stop: the peer may have the task already, and then has to be told to stop it.
      CancellationScope.nonCancellable(() =>
        held((on) =>
          on.peerOnce.peerSend({
            ...call,
            messageId: t.runId,
            task: t.task,
            hops: depth.depth ?? 1,
            ...(share === undefined ? {} : { maxTokens: Math.max(1, share) })
          })
        )
      )
    const from = { tenant: input.tenant, peer: t.agent }
    let waited = 0
    let delay = PEER_POLL_MS
    let timeoutMs = 0
    /** Waits longer each time, never past the peer's time. */
    const pause = async () => {
      const next = Math.min(delay, timeoutMs - waited)
      await sleep(next)
      waited += next
      delay = Math.min(delay * 2, pollMax(timeoutMs))
    }
    let sent: Awaited<ReturnType<typeof send>>
    try {
      sent = await send()
      timeoutMs = sent.timeoutMs
      // A busy peer started nothing, so the same message is sent again later.
      while (!sent.task) {
        if (waited >= timeoutMs) return await ended("-", "denied")
        await pause()
        sent = await send()
      }
    } catch (e) {
      if (isCancellation(e)) throw e
      // A peer that said no started nothing; one that did not answer may have.
      const refused = failureOf(e)?.type === "PeerRefused"
      return await ended("-", refused ? "denied" : "escalated")
    }
    const task = sent.task
    const stop = () => CancellationScope.nonCancellable(() => peers.peerCancel({ ...from, taskId: task.id }))
    let state: { state: string; status: string; output?: Record<string, unknown> | undefined } = task
    try {
      await audit(`peer:${t.agent}`, peerTask(task.id))
      // What it takes to send it does not count: its time starts when it has the task.
      waited = 0
      delay = PEER_POLL_MS
      while (state.state === "working") {
        if (waited >= timeoutMs) {
          // Told to stop, but what it did until then is not known.
          await stop().catch(() => undefined)
          return await ended(task.id, "escalated")
        }
        await pause()
        try {
          state = await peers.peerGet({ ...from, taskId: task.id })
        } catch (e) {
          if (isCancellation(e)) throw e // not reached now: asked again at the next turn, until the time is up
        }
      }
    } catch (e) {
      const stopped = await stop().catch(() => undefined)
      if (isCancellation(e)) {
        // The run is being stopped: what it asked of the peer, and what was heard, is still put on record. Runs under
        // way replay as before.
        if (patched("peer-stopped-recorded")) {
          // How the task ended is the peer's to say: as already read, or else as it answers the stop. One at work still
          // has taken the stop. Where it refused or said nothing, what it did is not known.
          const last = state.state === "working" ? stopped : state
          const status = !last
            ? "escalated"
            : last.state === "working"
            ? "cancelled"
            : peerStatus(last.state, last.status)
          await CancellationScope.nonCancellable(() => ended(task.id, status, last?.output ?? state.output))
        }
        throw e
      }
      return await ended(task.id, "escalated", state.output)
    }
    const answered = () => ended(task.id, peerStatus(state.state, state.status), state.output)
    // No agent here can answer a question, so the peer is told to stop. Only now that the question is in the run's
    // history: told by the activity that read it, a repeat of that activity would find the task cancelled. And only
    // once it is on record, which a run stopped while the peer is told does not undo. Runs under way replay as before.
    if (state.state === "input_required" && patched("peer-asks-stop")) {
      const recorded = await CancellationScope.nonCancellable(answered)
      await stop().catch(() => undefined)
      return recorded
    }
    return await answered()
  }

  try {
    // A member is part of its lead's run, which has its turn. Runs under way began without asking, and replay so.
    if (!parent && patched("turn")) {
      if (!(await waitForTurn())) return await finish("cancelled")
    } else {
      await update("running")
    }
    // Stopped while it looked for a worker with its version: that is how it ended, not that none was found.
    if (killed && patched("other-version")) return await finish("cancelled")
    if (agent.specHash) await audit("spec", agent.specHash)
    if (others.length > 0) await audit("versions", others.map(([name, version]) => `${name} ${version}`).join(" "))
    // Nothing is asked or called under anything but the admitted release. Only runs given one come this way, so those
    // under way replay as before.
    if (input.release && !serves(agent, input.release)) return await finish("parked", undefined, "release")
    // A trial tries the version the builder saw. Only trials come this way, so runs under way replay as before.
    if (input.trial?.agent && input.trial.agent !== agent.specHash) return await finish("parked", undefined, "version")
    // A member is held to the versions its lead started with.
    if (parent?.expect && !serves(agent, parent.expect)) return await finish("parked", undefined, "version")
    // One level of delegation: a member that leads a team of its own, or asks a peer, is not carried out.
    if (parent && (agent.team || agent.peers)) return await finish("parked", undefined, "nested")
    // A lead's release names its members too, and they must be what it names.
    if (input.release && !servesTeam(agent, input.release.team)) return await finish("parked", undefined, "release")
    const history: StepRecord[] = []
    const maxSteps = agent.limits.maxSteps
    const maxTokens = input.maxTotalTokens === undefined
      ? agent.limits.maxTotalTokens
      : Math.min(input.maxTotalTokens, agent.limits.maxTotalTokens ?? input.maxTotalTokens)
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

    /**
     * Whether the run was stopped while an activity was under way: what the model or policy then answers starts nothing.
     * A run that went on under the earlier version replays as it did.
     */
    const stopped = () => killed && patched("stop-before-acting")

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
        proposal = await held((on) =>
          on.think.nextStep({
            agentId: agent.id,
            tenant: input.tenant,
            ...(input.jobId ? { jobId: input.jobId } : {}),
            input: input.input,
            step,
            history,
            pinned,
            startedAt,
            ...(parent ? { assigned: true } : {})
          })
        )
      } catch (e) {
        rethrowFinal(e)
        return await finish("parked", undefined, recordFailed(e) ? "record" : "brain")
      }
      if (proposal.usage) tokensUsed += proposal.usage.inputTokens + proposal.usage.outputTokens
      if (stopped()) return await finish("cancelled")
      if (proposal.type === "finish") return await finish("succeeded", proposal.output)
      const note = proposal.note ? { note: proposal.note } : {}
      if (proposal.type === "ask") {
        // Only an agent declared as a conversation may wait for a person.
        if (!agent.conversation) return await finish("parked", undefined, "brain")
        if (replay) {
          // The person's replies come from the recording, in order.
          const text = replay.recording.replies[replies]
          await tell.say({ step, from: "agent", text: proposal.message })
          if (text === undefined) {
            await tell.notRecorded({ what: "reply", tool: ASK_TOOL, args: { message: proposal.message }, step })
            return await finish("unrecorded", undefined, "replay:reply")
          }
          replies++
          await tell.say({ step, from: "user", text, by: "recording" })
          history.push({ tool: ASK_TOOL, args: { message: proposal.message }, ...note, result: { reply: text } })
          continue
        }
        turn.reply = undefined
        turn.step = step // before it is shown, so an answer can never arrive too early to count
        const timeout = input.inputTimeoutMs ?? agent.limits.inputTimeoutMs ?? INPUT_TIMEOUT_MS
        await tell.say({ step, from: "agent", text: proposal.message, waitMs: timeout })
        await update("waiting_input")
        await condition(() => answer() !== undefined || killed, timeout)
        const reply = answer()
        turn.step = undefined
        if (killed) return await finish("cancelled")
        if (reply === undefined) return await finish("input_timeout", undefined, "input")
        await tell.say({ step, from: "user", text: reply.text, by: reply.by })
        await audit("message.received", reply.by)
        await update("running")
        history.push({ tool: ASK_TOOL, args: { message: proposal.message }, ...note, result: { reply: reply.text } })
        continue
      }
      if (proposal.type === "delegate") {
        // A test answers from its recording, which has no member runs: not supported.
        if ((!agent.team && !agent.peers) || replay) {
          return await finish("parked", undefined, replay ? "replay:delegate" : "brain")
        }
        if (members + proposal.tasks.length > MAX_MEMBER_RUNS) {
          const error = `no more than ${MAX_MEMBER_RUNS} member runs in one run`
          if (await repair("invalid_args", { tool: DELEGATE_TOOL, args: {}, ...note, error })) continue
          return await finish("budget_exceeded", undefined, "members")
        }
        // The call that asked may have spent the last of the budget: nobody is started on nothing.
        if (maxTokens !== undefined && tokensUsed >= maxTokens) {
          return await finish("budget_exceeded", undefined, "tokens")
        }
        const tasks = proposal.tasks.map((t, i) => ({ ...t, runId: `${runId}.${step}.${i + 1}` }))
        let allowed: boolean
        try {
          allowed = await held((on) =>
            on.tell.authorizeDelegation({
              agentId: agent.id,
              tenant: input.tenant,
              tasks,
              step,
              budgetRemainingPct,
              pinned,
              ...depth
            })
          ) === "allow"
        } catch (e) {
          rethrowFinal(e)
          if (recordFailed(e)) return await finish("parked", undefined, "record")
          const failure = failureOf(e)
          if (failure?.type === "InvalidArgs") {
            const record = { tool: DELEGATE_TOOL, args: {}, ...note, error: failure.message }
            if (await repair("invalid_args", record)) continue
          }
          allowed = false
        }
        await audit(`policy:${DELEGATE_TOOL}`, allowed ? "allow" : "deny")
        if (!allowed) return await finish("denied", undefined, `policy:${DELEGATE_TOOL}`)
        if (stopped()) return await finish("cancelled")

        // Asking a peer may change something there, and nothing over here can tell: a trial stops before it.
        if (trial && tasks.some((t) => agent.peers?.includes(t.agent))) {
          return await finish("would_write", undefined, `trial:${DELEGATE_TOOL}`)
        }

        members += tasks.length
        const share = maxTokens === undefined ? undefined : Math.floor((maxTokens - tokensUsed) / tasks.length)
        const scope = new CancellationScope()
        // With peers asked, every branch is waited for, also after one fails: each may have a task to stop over there.
        // Member runs alone go on as they did, so runs under way replay as before.
        const together = <A>(all: Array<Promise<A>>) =>
          tasks.some((t) => agent.peers?.includes(t.agent))
            ? Promise.allSettled(all).then((settled) =>
              settled.map((s) => {
                if (s.status === "rejected") throw s.reason
                return s.value
              })
            )
            : Promise.all(all)
        const running = scope.run(() =>
          together(tasks.map(async (t) => {
            if (agent.peers?.includes(t.agent)) return await askPeer(t, step, share)
            const expect = agent.members?.[t.agent]
            try {
              const member = await executeChild(agentRun, {
                workflowId: t.runId,
                args: [{
                  agentId: t.agent,
                  tenant: input.tenant,
                  requester: input.requester,
                  input: { task: t.task },
                  parent: { runId, step, depth: (depth.depth ?? 1) + 1, ...(expect ? { expect } : {}) },
                  ...(input.jobId ? { jobId: input.jobId } : {}),
                  ...(trial ? { trial: {} } : {}),
                  ...(input.approvalTimeoutMs ? { approvalTimeoutMs: input.approvalTimeoutMs } : {}),
                  ...(share === undefined ? {} : { maxTotalTokens: share })
                }]
              })
              return { ...t, status: member.status, output: member.output, tokens: member.tokens ?? 0 }
            } catch (e) {
              if (isCancellation(e)) throw e
              // It ended without saying how, so it may have written: a person looks before anyone asks again.
              return { ...t, status: "escalated" as const, output: undefined, tokens: 0 }
            }
          }))
        )
        // Stopping the lead stops its members, whichever comes first.
        await Promise.race([running, condition(() => killed)])
        if (killed) {
          scope.cancel()
          await running.catch(() => undefined)
          return await finish("cancelled")
        }
        const results = await running
        tokensUsed += results.reduce((sum, r) => sum + r.tokens, 0)
        // The prompt cuts a long step at its end, so each member gets a share: none may push another out of sight.
        const room = Math.floor(RESULTS_ROOM / results.length)
        history.push({
          tool: DELEGATE_TOOL,
          args: {},
          ...note,
          result: {
            results: results.map((r) => ({
              agent: r.agent,
              task: cut(r.task, TASK_SHOWN),
              status: r.status,
              ...(r.output ? { output: fitted(r.output, room) } : {})
            }))
          }
        })
        // A write whose result is unknown is a person's to look at: the lead must not ask for it again.
        if (results.some((r) => r.status === "escalated")) return await finish("escalated", undefined, "member")
        if (trial && results.some((r) => r.status === "would_write")) {
          return await finish("would_write", undefined, `trial:${DELEGATE_TOOL}`)
        }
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
        verdict = await held((on) =>
          on.tell.checkPolicy({
            tenant: input.tenant,
            agentId: agent.id,
            tool: tool.name,
            args: proposal.args,
            budgetRemainingPct,
            step,
            pinned,
            ...depth
          })
        )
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
        await tell.notRecorded({ what: "call", tool: tool.name, args: proposal.args, step })
        return await finish("unrecorded", undefined, `replay:${tool.name}`)
      }
      if (replay && recorded) {
        let approved = false
        if (verdict === "require_approval") {
          // Decided as it was: nobody is asked.
          const decided = recordedDecision(replay.recording, tool.name, proposal.args)
          if (decided === undefined) {
            await tell.notRecorded({ what: "approval", tool: tool.name, args: proposal.args, step })
            return await finish("unrecorded", undefined, "replay:approval")
          }
          await audit("approval.replayed", decided ? "approved" : "rejected")
          if (!decided) return await finish("rejected", undefined, "approval")
          approved = true
        }
        let answered
        try {
          answered = await held((on) =>
            on.tell.replayTool({
              agentId: agent.id,
              tool: tool.name,
              args: proposal.args,
              idempotencyKey: `${runId}:${step}:${tool.name}`,
              approved,
              step,
              pinned,
              answer: recorded
            })
          )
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
          await held((on) =>
            on.tell.holdWrite({ agentId: agent.id, tool: tool.name, args: proposal.args, step, pinned })
          )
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
        const described = await held((on) =>
          on.tell.describeTool({ agentId: agent.id, tool: tool.name, args: proposal.args, pinned })
        )
        Object.assign(summary, described.summary)
        const approvalId = approvalIdOf(runId, step)
        const timeout = input.approvalTimeoutMs ?? agent.limits.approvalTimeoutMs
        decision = undefined
        pendingApprovalId = approvalId
        await held((on) =>
          on.tell.requestApproval({
            approvalId,
            runId,
            tenant: input.tenant,
            requester: input.requester,
            agentId: agent.id,
            tool: tool.name,
            args: proposal.args,
            step,
            waitMs: timeout,
            pinned
          })
        )
        await audit("approval.requested", tool.name)
        await update("waiting_approval")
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
      // Nothing is awaited between this and the call: past it, the call is made and its result is recorded.
      if (stopped()) return await finish("cancelled")

      try {
        // The key is stable across retries and worker crashes, so a repeated write is the same write.
        const call = (on: Steps) =>
          (tool.atMostOnce ? on.once : tool.timeoutMs ? on.slow(tool.timeoutMs) : on.act).callTool({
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
            ...(replay ? { replaying: true } : {}),
            ...(parent ? { taskId: parent.runId } : {}),
            ...depth
          })
        // Stopping a lead must not leave a member's write half known, so it is waited for, and said.
        const made = async () => {
          const answer = await held(call)
          await audit(`tool:${tool.name}`, "ok")
          return answer
        }
        const result = await (parent && tool.sideEffect === "write" ? CancellationScope.nonCancellable(made) : made())
        history.push({ tool: tool.name, args: proposal.args, ...note, result })
      } catch (e) {
        if (isCancellation(e)) throw e
        // A write may have happened on an earlier attempt, so a person looks at it.
        if (definitionsChanged(e) && tool.sideEffect === "write") {
          return await finish("escalated", undefined, "definitions_changed")
        }
        if (definitionsChanged(e)) return await otherVersion()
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
      await CancellationScope.nonCancellable(async () => {
        await tell.audit({ runId, step: "finish", outcome: "cancelled" })
        // A member stopped with its lead says so itself: nobody else reports its run.
        if (parent) await update("cancelled", "cancelled")
      })
      return { status: "cancelled" }
    }
    // Nothing was done under the new definitions; the run stops where it was.
    if (definitionsChanged(e)) return await otherVersion()
    // Something said, or an approval asked for, could not be recorded: the run stops and says so, rather than failing
    // with its status left as it was.
    if (recordFailed(e)) return await finish("parked", undefined, "record")
    throw e
  }
}
