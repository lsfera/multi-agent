import type { ModelRequest } from "./model"

// Where the tokens of a run go, read from the requests it made. Pure: it takes the requests (as a recording or a test
// model saw them) and returns sizes. It counts characters, which are exact; `estimateTokens` turns them into a rough
// token count, which is not (no tokenizer ships here, and counting with the provider needs a key). Written for
// docs/harness-efficiency.md, step H0: nothing here changes a request.

/** A rough count for JSON-heavy English text. Use it to compare, never to bill. [Unverified against a tokenizer] */
export const estimateTokens = (chars: number): number => Math.round(chars / 3.5)

export interface HistoryProfile {
  /** The step that made it, from 1. */
  step: number
  tool: string
  callChars: number
  noteChars: number
  resultChars: number
  errorChars: number
  /** What the person answered an `ask_user` with. */
  saidChars: number
}

export interface RequestProfile {
  model: string
  /** Which agent and task it is for: runs are told apart by it. */
  runKey: string
  /** The step this request asks for, from 1. */
  step: number
  maxSteps: number
  system: number
  tools: number
  user: number
  /** system + tools + user: all the characters sent. */
  total: number
  // What the user text is made of; these add up to `user`.
  task: number
  calls: number
  notes: number
  results: number
  errors: number
  said: number
  rest: number
  history: HistoryProfile[]
}

const BLOCK = /^<untrusted_data kind="(task_input|note|tool_result|error)"(?: step="(\d+)")?>/
const SAID = /^<user_message(?: step="(\d+)")?>/
const CALL = /^(\d+)\. (\S+)/
const LAST = /\nStep (\d+) of at most (\d+)\. Call the next tool\.$/

/** The history part of a request: what only grows from one step of a run to the next. */
const historyOf = (user: string): string => {
  const from = user.indexOf("\nSteps so far:\n")
  const to = user.lastIndexOf("\n\nStep ")
  return from < 0 || to < from ? "" : user.slice(from, to)
}

export function profileRequest(req: ModelRequest): RequestProfile {
  const lines = req.user.split("\n")
  const out = { task: 0, calls: 0, notes: 0, results: 0, errors: 0, said: 0, rest: 0 }
  const byStep = new Map<number, HistoryProfile>()
  const entry = (step: number, tool = "") => {
    let e = byStep.get(step)
    if (!e) {
      byStep.set(step, e = { step, tool, callChars: 0, noteChars: 0, resultChars: 0, errorChars: 0, saidChars: 0 })
    }
    return e
  }
  lines.forEach((line, i) => {
    // A line and the newline after it: so the parts add up to the whole.
    const n = line.length + (i < lines.length - 1 ? 1 : 0)
    const block = BLOCK.exec(line)
    const call = CALL.exec(line)
    const said = SAID.exec(line)
    if (block) {
      const [, kind, step] = block
      if (kind === "task_input") out.task += n
      else if (kind === "note") (out.notes += n, entry(Number(step)).noteChars += n)
      else if (kind === "tool_result") (out.results += n, entry(Number(step)).resultChars += n)
      else (out.errors += n, entry(Number(step)).errorChars += n)
    } else if (said) {
      out.said += n
      if (said[1]) entry(Number(said[1])).saidChars += n
    } else if (call) {
      out.calls += n
      entry(Number(call[1]), call[2]).callChars += n
      byStep.get(Number(call[1]))!.tool = call[2]!
    } else out.rest += n
  })
  const last = LAST.exec(req.user)
  const system = req.system.length
  const tools = JSON.stringify(req.tools).length
  const instructions = req.system.slice(0, req.system.indexOf("How you work:"))
  // What the run is about: the task input, or for a conversation the person's opening words.
  const task = lines.find((l) => l.startsWith("<untrusted_data kind=\"task_input\"") || /^<user_message>/.test(l)) ?? ""
  return {
    model: req.model,
    runKey: `${req.provider ?? ""}|${req.model}|${instructions}|${task}`,
    step: last ? Number(last[1]) : 0,
    maxSteps: last ? Number(last[2]) : 0,
    system,
    tools,
    user: req.user.length,
    total: system + tools + req.user.length,
    ...out,
    history: [...byStep.values()].sort((a, b) => a.step - b.step)
  }
}

/**
 * The requests of each run, in step order. Requests arrive as they were made, runs of one agent and task possibly
 * interleaved: a request goes on the open run that has an earlier step and whose history it continues, else it starts
 * another run. Two runs with the same history so far cannot be told apart, and are the same to a profile. Longest first.
 */
export function groupRuns(requests: ReadonlyArray<ModelRequest>): RequestProfile[][] {
  type Open = { steps: RequestProfile[]; history: string }
  const open = new Map<string, Open[]>()
  const runs: RequestProfile[][] = []
  for (const r of requests) {
    const p = profileRequest(r)
    const history = historyOf(r.user)
    // Runs of one agent and task can overlap: this request goes on the open run whose history it continues.
    const mine = open.get(p.runKey)?.find((o) =>
      p.step > o.steps[o.steps.length - 1]!.step && history.startsWith(o.history)
    )
    if (mine) {
      mine.steps.push(p)
      mine.history = history
    } else {
      const fresh = { steps: [p], history }
      open.set(p.runKey, [...open.get(p.runKey) ?? [], fresh])
      runs.push(fresh.steps)
    }
  }
  return runs.sort((a, b) => b.length - a.length || a[0]!.model.localeCompare(b[0]!.model))
}

export interface RunProfile {
  model: string
  steps: number
  /** All the characters sent over the run. */
  sent: number
  /** The characters the run made: the fixed part once, and each step's call, note and result once. */
  made: number
  /** sent / made: how many times, on average, what the run made was sent. */
  resentFactor: number
  /** The share of what was sent that is system prompt and tool schemas (what caching reads). */
  fixedShare: number
  /** The share that is tool results, and the share that is the agent's notes. */
  resultShare: number
  noteShare: number
  /** The largest request, and the last one. */
  maxRequest: number
  /** Characters sent per step. */
  perStep: number[]
  /**
   * What sending only the last `keep` results of each request would leave out, in characters: an upper bound, since a
   * stub is sent in place of each and a write's result would stay. Counted over the whole run.
   */
  maskable: (keep: number) => number
}

export function profileRun(run: ReadonlyArray<RequestProfile>): RunProfile {
  const last = run[run.length - 1]!
  const sent = run.reduce((s, p) => s + p.total, 0)
  const made = last.system + last.tools + last.task +
    last.history.reduce((s, h) => s + h.callChars + h.noteChars + h.resultChars + h.errorChars + h.saidChars, 0)
  const sum = (f: (p: RequestProfile) => number) => run.reduce((s, p) => s + f(p), 0)
  return {
    model: last.model,
    steps: run.length,
    sent,
    made,
    resentFactor: made === 0 ? 0 : sent / made,
    fixedShare: sent === 0 ? 0 : sum((p) => p.system + p.tools) / sent,
    resultShare: sent === 0 ? 0 : sum((p) => p.results) / sent,
    noteShare: sent === 0 ? 0 : sum((p) => p.notes) / sent,
    maxRequest: Math.max(...run.map((p) => p.total)),
    perStep: run.map((p) => p.total),
    maskable: (keep) =>
      sum((p) => p.history.slice(0, Math.max(0, p.history.length - keep)).reduce((s, h) => s + h.resultChars, 0))
  }
}

/** The sizes (characters) a run is made of, for a projection. */
export interface Shape {
  /** System prompt and tool schemas: sent at every step. */
  fixed: number
  task: number
  /** One step's call line, its note, and its result. */
  call: number
  note: number
  result: number
  /** The line that ends a request (`Step N of at most M...`): different at every step, so never cached. */
  tail: number
}

export interface Plan {
  /** Keep the provider's prompt cache (docs/caching-assessment.md). */
  cache: boolean
  /** Hide results older than the last `keep`, all at once every `keep` steps; 0 for never. */
  keep: number
}

/** What a result is replaced with: a line saying what was left out. */
export const STUB_CHARS = 150

/** What the cache charges against ordinary input: a read, and a write. (5-minute lifetime; Anthropic's published ratios.) */
export const CACHE_READ = 0.1
export const CACHE_WRITE = 1.25

/**
 * What a run of `steps` steps costs to send, in characters of ordinary input: every character at 1, or with the cache
 * on, a read at 0.1, a write at 1.25 and the tail at 1. A model, not a measurement: it assumes every step comes within
 * the cache's lifetime and that the provider caches the whole prefix it is told to. Masking is by blocks, so that
 * between two blocks the request only grows at the end, and a cache can be read.
 */
export function projectRun(shape: Shape, steps: number, plan: Plan): { sent: number; cost: number } {
  let sent = 0
  let cost = 0
  let before: string[] = []
  let hidden = 0
  for (let k = 1; k <= steps; k++) {
    const done = k - 1
    // At a block step, everything older than the last `keep` results is hidden at once.
    if (plan.keep > 0 && done > plan.keep && (done - plan.keep) % plan.keep === 0) hidden = done - plan.keep
    const segments: Array<[string, number]> = [["fixed", shape.fixed], ["task", shape.task]]
    for (let i = 1; i <= done; i++) {
      const masked = i <= hidden
      segments.push([masked ? `s${i}` : `r${i}`, shape.call + shape.note + (masked ? STUB_CHARS : shape.result)])
    }
    const prefix = segments.reduce((n, [, c]) => n + c, 0)
    sent += prefix + shape.tail
    if (!plan.cache) {
      cost += prefix + shape.tail
    } else {
      // What is already in the cache: the segments, from the front, that are as they were at the last step.
      let same = 0
      let cached = 0
      while (same < segments.length && same < before.length && segments[same]![0] === before[same]) {
        cached += segments[same]![1]
        same++
      }
      cost += cached * CACHE_READ + (prefix - cached) * CACHE_WRITE + shape.tail
    }
    before = segments.map(([id]) => id)
  }
  return { sent, cost }
}
