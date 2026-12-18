import { readFileSync } from "node:fs"
import type { ModelRequest } from "./model"
import { estimateTokens, groupRuns, profileRun, projectRun, type RunProfile } from "./profile"

// pnpm --filter @agent-platform/arc-llm token-profile <file.jsonl>...
// Each line is a ModelRequest (see TOKEN_PROFILE_FILE in fixtures.ts). Prints one row per run and the totals.

const files = process.argv.slice(2)
if (files.length === 0) {
  console.error("usage: profile <requests.jsonl>...")
  process.exit(2)
}
let skipped = 0
const requests = files.flatMap((f) =>
  readFileSync(f, "utf8").split("\n").filter(Boolean).flatMap((line) => {
    try {
      const r = JSON.parse(line) as Partial<ModelRequest>
      if (
        typeof r.system === "string" && typeof r.user === "string" && Array.isArray(r.tools) &&
        typeof r.model === "string"
      ) {
        return [r as ModelRequest]
      }
    } catch {
      // a line torn by two writers at once
    }
    skipped++
    return []
  })
)
if (skipped > 0) console.error(`Skipped ${skipped} lines that are not a request.`)
const KEEP = Number(process.env.KEEP ?? 3)
const runs = groupRuns(requests).map((r) => ({ run: r, profile: profileRun(r) }))
const pct = (x: number) => `${Math.round(x * 100)}%`
const k = (chars: number) => `${(estimateTokens(chars) / 1000).toFixed(1)}k`

const row = (name: string, p: RunProfile) =>
  `| ${name} | ${p.steps} | ${k(p.sent)} | ${k(p.made)} | ${p.resentFactor.toFixed(1)}x | ${pct(p.fixedShare)} | ${
    pct(p.resultShare)
  } | ${pct(p.noteShare)} | ${k(p.maxRequest)} | ${pct(p.sent === 0 ? 0 : p.maskable(KEEP) / p.sent)} |`

console.log(`${requests.length} requests, ${runs.length} runs. Tokens are characters / 3.5 (an estimate).\n`)
console.log(
  `| run | steps | sent | made | sent/made | system+tools | results | notes | largest request | results hidden (keep ${KEEP}) |`
)
console.log("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |")
// Many tests make the same short run: show the runs that go on, and count the rest.
const shown = runs.filter((r) => r.profile.steps >= 3)
shown.forEach(({ run, profile }, i) => console.log(row(`${run[0]!.model} #${i + 1}`, profile)))
const short = runs.length - shown.length
if (short > 0 && runs.some((r) => r.profile.steps < 3 && r.profile.sent > 0)) {
  const one = runs.filter((r) => r.profile.steps < 3).map((r) => r.profile)
  console.log(
    `\n${short} runs of 1 or 2 steps (not listed): ${k(one.reduce((s, p) => s + p.sent, 0))} sent in all, ${
      pct(one.reduce((s, p) => s + p.fixedShare * p.sent, 0) / one.reduce((s, p) => s + p.sent, 0))
    } of it system prompt and tool schemas.`
  )
}

const multi = runs.filter((r) => r.profile.steps >= 3)
const total = (f: (p: RunProfile) => number, set = multi) => set.reduce((s, r) => s + f(r.profile), 0)
const sent = total((p) => p.sent)
console.log(`\nRuns of 3 steps or more: ${multi.length} of ${runs.length}.`)
if (sent > 0) {
  console.log(
    `Of what they sent: system+tools ${pct(total((p) => p.fixedShare * p.sent) / sent)}, results ${
      pct(total((p) => p.resultShare * p.sent) / sent)
    }, notes ${
      pct(total((p) => p.noteShare * p.sent) / sent)
    }; hiding all but the last ${KEEP} results leaves out up to ${pct(total((p) => p.maskable(KEEP)) / sent)}.`
  )
}

// A projection from the sizes these runs have: what a longer run of the same shape would send. The runs above are
// short, so their shares say little about long ones; the pieces they are made of (the prompt, the tool schemas, a
// result, a note) do carry over. A model, not a measurement: see projectRun.
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s.length === 0 ? 0 : s[Math.floor(s.length / 2)]!
}
const all = runs.flatMap((r) => r.run)
const entries = all.flatMap((p) => p.history)
const measured = {
  fixed: median(runs.map((r) => r.run[0]!.system + r.run[0]!.tools)),
  task: median(all.map((p) => p.task)),
  call: median(entries.map((h) => h.callChars)),
  note: median(entries.map((h) => h.noteChars).filter((n) => n > 0)),
  result: median(entries.map((h) => h.resultChars).filter((n) => n > 0)),
  tail: median(all.map((p) => p.rest))
}
console.log(
  `\nMeasured pieces (median, characters): system+tools ${measured.fixed}, task ${measured.task}, a call ${measured.call}, a note ${measured.note}, a result ${measured.result}, the lines around the history ${measured.tail}.`
)
// A piece that no run had cannot be projected: say so, and stop, rather than assume it is empty.
const missing = ([["a result", measured.result], ["a note", measured.note], ["a call", measured.call]] as const)
  .filter(([, n]) => n === 0).map(([name]) => name)
if (all.length === 0 || missing.length > 0) {
  console.log(`\nNo projection: these runs have no ${missing.join(", ") || "requests"} to measure it from.`)
  process.exit(0)
}
const STEPS = [3, 5, 10, 20, 40]
const results = [["small", 500], ["measured", measured.result], ["large", 4000]] as const
const plans = [
  ["nothing", { cache: false, keep: 0 }],
  ["hide old results", { cache: false, keep: KEEP }],
  ["cache", { cache: true, keep: 0 }],
  ["cache + hide", { cache: true, keep: KEEP }]
] as const
console.log(
  `\nWhat a run of that shape costs to send, as a share of sending it as it is today (100). Cache reads count 0.1, writes 1.25. Hiding keeps the last ${KEEP} results.\n`
)
console.log(`| result | steps | sent today | ${plans.slice(1).map(([n]) => n).join(" | ")} |`)
console.log("| --- | ---: | ---: | ---: | ---: | ---: |")
for (const [label, chars] of results) {
  for (const n of STEPS) {
    const shape = { ...measured, result: chars }
    const base = projectRun(shape, n, plans[0][1])
    const cells = plans.slice(1).map(([, plan]) => Math.round(100 * projectRun(shape, n, plan).cost / base.cost))
    console.log(`| ${label} (${chars}) | ${n} | ${k(base.sent)} | ${cells.join(" | ")} |`)
  }
}
