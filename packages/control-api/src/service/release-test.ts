import type { Run, RunEvent } from "../domain/types"

// Whether a run gave the answer a job's test expects. Read from the run record, which is append-only, so a finished
// test reads the same every time. Moved here from the worker's demo-test, which now asks the API.

export type Expected = Readonly<Record<string, string | number | boolean>>

/** `running`: not finished. `would_write`: the trial reached a write first, so there is no answer to check. */
export type TestResult =
  | { result: "running" }
  | { result: "pass" }
  | { result: "fail"; problems: string[] }
  | { result: "would_write"; problems: string[] }

/** A comma separated list may come back in any order. */
const comparable = (value: unknown) => String(value).split(",").map((x) => x.trim()).sort().join(", ")

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/** The answer the agent finished with: the last proposal that was a finish. */
export const answerOf = (events: readonly RunEvent[]): Record<string, unknown> | undefined => {
  const finished = events.flatMap((e) =>
    e.kind === "model" && "proposal" in e && e.proposal.type === "finish" && isObject(e.proposal.output)
      ? [e.proposal.output]
      : []
  )
  return finished.at(-1)
}

const DONE = new Set(["succeeded", "failed", "cancelled"])

export const testResult = (expect: Expected, run: Run | undefined, events: readonly RunEvent[]): TestResult => {
  if (!run || !DONE.has(run.status)) return { result: "running" }
  if (run.outcome === "would_write") {
    const held = events.filter((e) => e.kind === "would_write").map((e) => `it would call ${e.tool}`)
    return { result: "would_write", problems: held.length > 0 ? held : ["it reached a write"] }
  }
  if (run.status !== "succeeded") return { result: "fail", problems: [`the run ended ${run.outcome ?? run.status}`] }
  const answer = answerOf(events) ?? {}
  const given = (field: string) => Object.hasOwn(answer, field) ? answer[field] : undefined
  const wrong = Object.entries(expect).filter(([field, expected]) => comparable(given(field)) !== comparable(expected))
  return wrong.length === 0
    ? { result: "pass" }
    : {
      result: "fail",
      problems: wrong.map(([field, expected]) =>
        Object.hasOwn(answer, field)
          ? `${field}: expected ${expected}, got ${JSON.stringify(answer[field])}`
          : `${field}: expected ${expected}, got nothing`
      )
    }
}
