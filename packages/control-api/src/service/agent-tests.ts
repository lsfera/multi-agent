import type { AgentTest, Expectations, Match, RecordedCall, Recording, TestEnd } from "@agent-platform/contracts"
import type { Approval, Run, RunEvent } from "../domain/types"
import { answerOf } from "./release-test"

// Keeping a run as a test of its agent, and reading how a run of that test went. Pure: both read the run record, which
// is append-only, so a finished run reads the same every time.

type Event<K extends RunEvent["kind"]> = Extract<RunEvent, { kind: K }>
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
/** What `recordedObject` keeps of something too large to record whole. */
const cut = (o: Record<string, unknown>) => Object.keys(o).length === 1 && "truncated" in o

/** What a test of this run would hold, or why the run cannot be one. */
export type Kept =
  | {
    ok: true
    input: Record<string, string | number | boolean>
    recording: Recording
    ends: TestEnd
    end: Record<string, unknown>
  }
  | { ok: false; reason: string }

/** The run's end as a test checks it: the fields of its answer, or the arguments of the write it stopped at. */
const endOf = (run: Run, events: readonly RunEvent[]): { ends: TestEnd; end: Record<string, unknown> } | string => {
  if (run.outcome === "succeeded") {
    const answer = answerOf(events)
    return answer ? { ends: { of: "answer" }, end: answer } : "the run finished without an answer"
  }
  if (run.outcome === "would_write") {
    const held = events.filter((e): e is Event<"would_write"> => e.kind === "would_write").at(-1)
    return held ? { ends: { of: "write", tool: held.tool }, end: held.args } : "the run has no write recorded"
  }
  return "only a run that answered, or a trial that stopped at a write, can be kept as a test"
}

export const keepable = (run: Run, events: readonly RunEvent[], approvals: readonly Approval[]): Kept => {
  if (
    run.status === "queued" || run.status === "running" || run.status === "waiting_approval" ||
    run.status === "waiting_input"
  ) {
    return { ok: false, reason: "the run has not finished" }
  }
  // It was told its input was an assignment, which a test would not tell it again.
  if (run.parent !== undefined) {
    return { ok: false, reason: "a member's run cannot be kept as a test: try the agent on its own and keep that run" }
  }
  // What a team did is in its members' runs, which a test's recording does not hold.
  if (events.some((e) => e.kind === "delegation")) {
    return { ok: false, reason: "a run that handed tasks to a team cannot be kept as a test: test its members" }
  }
  const ended = endOf(run, events)
  if (typeof ended === "string") return { ok: false, reason: ended }
  const started = events.find((e): e is Event<"input"> => e.kind === "input")
  const input: Record<string, string | number | boolean> = {}
  for (const [k, v] of Object.entries(started?.input ?? {})) {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
      return { ok: false, reason: "the run's input is not plain values" }
    }
    input[k] = v
  }
  // Each step's call as it finally went: a retried call is the same call, and its last attempt is what the run used.
  const results = new Map<string, Event<"tool_result">>()
  for (const e of events) if (e.kind === "tool_result") results.set(`${e.step}:${e.tool}`, e)
  const calls: RecordedCall[] = []
  const counted = new Set<string>()
  for (const e of events) {
    if (e.kind !== "tool_call") continue
    const at = `${e.step}:${e.tool}`
    const result = results.get(at)
    if (counted.has(at) || !result) continue
    counted.add(at)
    if (cut(e.args) || (result.ok && cut(result.result))) {
      return { ok: false, reason: `what ${e.tool} was given or answered was too large to record whole` }
    }
    calls.push(
      result.ok
        ? { tool: e.tool, args: e.args, ok: true, result: result.result }
        : { tool: e.tool, args: e.args, ok: false, problem: result.problem }
    )
  }
  // A call made with an approval was approved (or its approval waived by an admission); a rejected one was not made.
  const decided = new Map<string, Approval["status"]>(approvals.map((a) => [a.id, a.status]))
  const approvalsOf = [
    ...events.flatMap((e) =>
      e.kind === "tool_call" && e.approved ? [{ tool: e.tool, args: e.args, approved: true }] : []
    ),
    ...events.flatMap((e) =>
      e.kind === "approval" && decided.get(e.approvalId) === "rejected"
        ? [{ tool: e.tool, args: e.args, approved: false }]
        : []
    )
  ]
  const replies = events.flatMap((e) => e.kind === "message" && e.from === "user" ? [e.text] : [])
  return { ok: true, input, recording: { calls, replies, approvals: approvalsOf }, ends: ended.ends, end: ended.end }
}

/** A comma separated list may come back in any order. */
const items = (v: unknown) => String(v).split(",").map((x) => x.trim()).filter(Boolean).sort().join(", ")

export const matches = (match: Match, actual: unknown, expected: string | number | boolean): boolean =>
  match === "equals"
    ? String(actual).trim() === String(expected).trim()
    : match === "same_items"
    ? items(actual) === items(expected)
    : String(actual).toLowerCase().includes(String(expected).toLowerCase())

const MATCH_TEXT: Record<Match, string> = { equals: "", same_items: "the items ", contains: "something containing " }

/** What did not hold, in words. */
export const unmet = (expect: Expectations, got: Record<string, unknown>): string[] =>
  Object.entries(expect).flatMap(([field, { match, value }]) =>
    !Object.hasOwn(got, field)
      ? [`${field}: expected ${MATCH_TEXT[match]}${value}, got nothing`]
      : matches(match, got[field], value)
      ? []
      : [`${field}: expected ${MATCH_TEXT[match]}${value}, got ${JSON.stringify(got[field])}`]
  )

export type TestOutcome = { result: "running" } | { result: "pass" } | { result: "fail"; problems: string[] }

const DONE = new Set(["succeeded", "failed", "cancelled"])

/** Why a test needed what it was not given, from the entry the run wrote when it stopped. */
const lacking = (e: Event<"not_recorded">) =>
  e.what === "reply"
    ? `it asked the person more than they answered: ${JSON.stringify(e.args.message ?? "")}`
    : e.what === "approval"
    ? `it needed an approval for ${e.tool} with ${JSON.stringify(e.args)} that the recording does not have`
    : `it called ${e.tool} with ${JSON.stringify(e.args)}, which the recording does not have`

/** How one run of a test went. */
export const testOutcome = (test: AgentTest, run: Run | undefined, events: readonly RunEvent[]): TestOutcome => {
  if (!run || !DONE.has(run.status)) return { result: "running" }
  const fail = (problems: string[]): TestOutcome => ({ result: "fail", problems })
  if (run.outcome === "unrecorded") {
    const missing = events.filter((e): e is Event<"not_recorded"> => e.kind === "not_recorded").map(lacking)
    return fail(missing.length > 0 ? missing : ["it needed something the recording does not have"])
  }
  const held = events.filter((e): e is Event<"would_write"> => e.kind === "would_write").at(-1)
  if (test.ends.of === "write") {
    if (run.outcome !== "would_write" || !held) return fail([`it ended ${run.outcome ?? run.status}, not at a write`])
    if (held.tool !== test.ends.tool) return fail([`it would call ${held.tool}, not ${test.ends.tool}`])
    const problems = unmet(test.expect, held.args)
    return problems.length === 0 ? { result: "pass" } : fail(problems)
  }
  if (run.outcome === "would_write" && held) return fail([`it would call ${held.tool} instead of answering`])
  if (run.outcome !== "succeeded") return fail([`the run ended ${run.outcome ?? run.status}`])
  const answer = answerOf(events)
  const problems = unmet(test.expect, isObject(answer) ? answer : {})
  return problems.length === 0 ? { result: "pass" } : fail(problems)
}
