// What the run page and the chat show, worked out from a run's record. Pure, so it is tested without a browser.
import type { AuditEntry, Run, RunDetail, RunEvent } from "@agent-platform/control-api/types"

export const isActive = (run: Run) =>
  run.status === "running" || run.status === "waiting_approval" || run.status === "waiting_input"

type Event<K extends RunEvent["kind"]> = Extract<RunEvent, { kind: K }>
const of = <K extends RunEvent["kind"]>(events: readonly RunEvent[], kind: K) =>
  events.filter((e): e is Event<K> => e.kind === kind)

const at = (ts: string) => Date.parse(ts)

/** A field of a recorded object, when it is text. What is recorded is data: nothing about it is assumed. */
const textOf = (o: Record<string, unknown> | undefined, key: string) => {
  const v = o?.[key]
  return typeof v === "string" ? v : undefined
}
const objectOf = (o: Record<string, unknown> | undefined, key: string): Record<string, unknown> | undefined => {
  const v = o?.[key]
  return v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined
}

/** What a step was read as; nothing when the agent could not decide. */
const proposalOf = (e: Event<"model">) => "proposal" in e ? e.proposal : undefined
/** Why a step, a policy check or a tool call came to nothing. */
const problemOf = (e: Event<"model" | "policy" | "tool_result">) => "problem" in e ? e.problem : undefined
/** What policy said, or why it could not say. */
const policyText = (e: Event<"policy">) =>
  "decision" in e ? (e.decision === "require_approval" ? "needs approval" : e.decision) : e.problem
const policyFailed = (e: Event<"policy">) => !("decision" in e) || e.decision === "deny"

/** When the run ended, as far as anything written says; now, while it is still going. */
export const endOf = (detail: RunDetail, now: number) =>
  isActive(detail.run) ? now : Math.max(
    at(detail.run.startedAt),
    ...detail.events.map((e) => at(e.ts)),
    ...detail.audit.map((a) => at(a.ts))
  )

/** What a step of the agent came to, in a few words. */
export const stepTitle = (e: Event<"model">) => {
  const proposal = proposalOf(e)
  switch (textOf(proposal, "type")) {
    case "tool":
      return `chose ${textOf(proposal, "tool")}`
    case "ask":
      return "asked the person"
    case "finish":
      return "finished"
    case "invalid":
      return "gave an unusable answer"
    default:
      return problemOf(e) ?? "gave no answer"
  }
}

export const totals = (detail: RunDetail) => {
  const calls = of(detail.events, "model").flatMap((e) => e.calls)
  return {
    modelCalls: calls.length,
    inputTokens: calls.reduce((n, c) => n + (c.response?.usage.inputTokens ?? 0), 0),
    outputTokens: calls.reduce((n, c) => n + (c.response?.usage.outputTokens ?? 0), 0),
    toolCalls: of(detail.events, "tool_call").length
  }
}

/** What the run was given and, once it finished with one, what it answered. */
export const inputOf = (detail: RunDetail) => of(detail.events, "input")[0]?.input
export const outputOf = (detail: RunDetail) => {
  const finished = of(detail.events, "model").map(proposalOf).filter((p) => textOf(p, "type") === "finish").at(-1)
  return objectOf(finished, "output")
}

// ---- Timeline ----

/** `waiting`: on a person. `mark`: a moment rather than a length of time. */
export type SpanKind = "model" | "tool" | "waiting" | "mark"
export interface Span {
  /** The entry of the record it opens. */
  eventId: string
  kind: SpanKind
  label: string
  start: number
  end: number
  failed?: boolean
  /** Still going. */
  open?: boolean
}

export const spansOf = (detail: RunDetail, now: number): Span[] => {
  const end = endOf(detail, now)
  const active = isActive(detail.run)
  const spans: Span[] = []
  const asked = new Set<string>()
  for (const e of detail.events) {
    const ts = at(e.ts)
    switch (e.kind) {
      case "input":
        spans.push({ eventId: e.id, kind: "mark", label: "Started", start: ts, end: ts })
        break
      case "model":
        spans.push({
          eventId: e.id,
          kind: "model",
          label: `Model ${stepTitle(e)}`,
          start: ts - e.durationMs,
          end: ts,
          failed: problemOf(e) !== undefined
        })
        break
      case "policy":
        spans.push({
          eventId: e.id,
          kind: "mark",
          label: `Policy: ${policyText(e)}`,
          start: ts,
          end: ts,
          failed: policyFailed(e)
        })
        break
      case "approval": {
        // A retried request is one wait.
        if (asked.has(e.approvalId)) break
        asked.add(e.approvalId)
        const decided = detail.approvals.find((a) => a.id === e.approvalId)
        spans.push({
          eventId: e.id,
          kind: "waiting",
          label: `Approval of ${e.tool}`,
          start: ts,
          end: decided?.decidedAt ? at(decided.decidedAt) : end,
          failed: decided?.status === "rejected",
          open: active && !decided?.decidedAt
        })
        break
      }
      case "tool_call": {
        const result = of(detail.events, "tool_result").find((r) =>
          r.step === e.step && r.tool === e.tool && r.attempt === e.attempt
        )
        spans.push({
          eventId: result?.id ?? e.id,
          kind: "tool",
          label: e.tool,
          start: ts,
          end: result ? ts + result.durationMs : end,
          failed: result ? !result.ok : false,
          open: active && !result
        })
        break
      }
      case "would_write":
        spans.push({ eventId: e.id, kind: "mark", label: `Would call ${e.tool}`, start: ts, end: ts })
        break
      case "message": {
        if (e.from !== "agent") break
        const reply = of(detail.events, "message").find((m) => m.from === "user" && m.step === e.step)
        spans.push({
          eventId: e.id,
          kind: "waiting",
          label: "Waiting for the person",
          start: ts,
          end: reply ? at(reply.ts) : end,
          open: active && !reply
        })
        break
      }
    }
  }
  return spans
}

export const duration = (ms: number) => {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  const s = Math.round(ms / 1000)
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
}

const STEPS = [100, 200, 500, 1e3, 2e3, 5e3, 1e4, 15e3, 3e4, 6e4, 12e4, 3e5, 6e5, 18e5, 36e5, 216e5, 864e5]

/** Round times to label the axis with: at most six, from zero. */
export const ticks = (total: number) => {
  const step = STEPS.find((s) => total / s <= 5) ?? Math.ceil(total / 5)
  return Array.from({ length: Math.floor(total / step) + 1 }, (_, i) => i * step)
}

// ---- Event history ----

export type Group = "model" | "tools" | "governance" | "conversation" | "audit"
export type Entry =
  | { id: string; ts: string; group: Group; title: string; failed?: boolean; event: RunEvent; audit?: undefined }
  | { id: string; ts: string; group: "audit"; title: string; failed?: undefined; audit: AuditEntry; event?: undefined }

const describe = (e: RunEvent): Pick<Entry, "title" | "failed"> & { group: Group } => {
  switch (e.kind) {
    case "input":
      return { group: "conversation", title: `Run started by ${e.requester}` }
    case "model":
      return { group: "model", title: `Model ${stepTitle(e)}`, failed: problemOf(e) !== undefined }
    case "policy":
      return {
        group: "governance",
        title: `Policy on ${e.tool}: ${policyText(e)}`,
        failed: policyFailed(e)
      }
    case "approval":
      return { group: "governance", title: `Approval asked for ${e.tool} (amount ${e.amount})` }
    case "tool_call":
      return { group: "tools", title: `Calling ${e.tool}` }
    case "tool_result":
      return { group: "tools", title: `${e.tool} ${e.ok ? "answered" : "failed"}`, failed: !e.ok }
    case "would_write":
      return { group: "tools", title: `Would call ${e.tool}: not called, this is a trial` }
    case "message":
      return {
        group: "conversation",
        title: e.from === "agent" ? "Agent said" : `${e.by ?? "The person"} said`
      }
  }
}

/** The record and the audit log as one list, in the order things happened. */
export const entriesOf = (detail: RunDetail): Entry[] =>
  [
    ...detail.events.map((event): Entry => ({ id: event.id, ts: event.ts, event, ...describe(event) })),
    ...detail.audit.map((audit, i): Entry => ({
      id: `audit-${i}`,
      ts: audit.ts,
      group: "audit",
      title: `${audit.step}: ${audit.outcome}`,
      audit
    }))
    // Stable, so entries of one instant keep the order they were written in.
  ].sort((a, b) => at(a.ts) - at(b.ts))

// ---- Chat ----

type Approval = RunDetail["approvals"][number]
export type Item =
  { id: string } &
  (
    | { type: "user"; text: string }
    | { type: "agent"; text: string }
    | { type: "chose"; tool: string }
    | { type: "tool"; tool: string; state: "running" | "done" | "failed" | "unknown"; result?: unknown }
    | { type: "approval"; tool: string; args: Record<string, unknown>; approval: Approval | undefined }
    /** A trial stopped before a write: what it would have sent. */
    | { type: "held"; tool: string; args: Record<string, unknown> }
    | { type: "problem"; text: string }
    | { type: "answer"; output: Record<string, unknown> }
    | { type: "ended"; outcome: string }
  )

export const transcriptOf = (detail: RunDetail): Item[] => {
  const items: Item[] = []
  const active = isActive(detail.run)
  const asked = new Set<string>()
  for (const e of detail.events) {
    if (e.kind === "input") {
      const opening = textOf(e.input, "message")
      if (opening) items.push({ id: e.id, type: "user", text: opening })
    } else if (e.kind === "message") {
      items.push({ id: e.id, type: e.from, text: e.text })
    } else if (e.kind === "model") {
      if ("problem" in e) {
        items.push({ id: e.id, type: "problem", text: `The agent could not go on: ${e.problem}.` })
        continue
      }
      const type = textOf(e.proposal, "type")
      const tool = textOf(e.proposal, "tool")
      if (type === "tool" && tool) items.push({ id: e.id, type: "chose", tool })
      const output = type === "finish" ? objectOf(e.proposal, "output") : undefined
      if (output) items.push({ id: e.id, type: "answer", output })
    } else if (e.kind === "approval") {
      if (asked.has(e.approvalId)) continue
      asked.add(e.approvalId)
      items.push({
        id: e.id,
        type: "approval",
        tool: e.tool,
        args: e.args,
        approval: detail.approvals.find((a) => a.id === e.approvalId)
      })
    } else if (e.kind === "would_write") {
      items.push({ id: e.id, type: "held", tool: e.tool, args: e.args })
    } else if (e.kind === "tool_call") {
      const result = of(detail.events, "tool_result").find((r) =>
        r.step === e.step && r.tool === e.tool && r.attempt === e.attempt
      )
      items.push({
        id: e.id,
        type: "tool",
        tool: e.tool,
        state: result ? (result.ok ? "done" : "failed") : active ? "running" : "unknown",
        ...(result?.ok ? { result: result.result } : {})
      })
    }
  }
  if (!active) items.push({ id: "ended", type: "ended", outcome: detail.run.outcome ?? detail.run.status })
  return items
}

/**
 * Text cut into plain runs, web addresses, and what a model wrote in **bold**. No other Markdown is read, and nothing
 * becomes HTML: the page builds the elements. The event history keeps the text exactly as it was said.
 */
export const linked = (text: string): Array<{ text: string; href?: string; strong?: boolean }> =>
  text.split(/\*\*([^*\n]+)\*\*/).flatMap((run, i) =>
    run.split(/(https?:\/\/[^\s<>"'`]+[^\s<>"'`.,;:!?)\]}])/).map((part, j) => ({
      text: part,
      ...(j % 2 === 1 ? { href: part } : {}),
      ...(i % 2 === 1 ? { strong: true } : {})
    }))
  ).filter((p) => p.text !== "")
