import type { ModelCall, RunEvent } from "@agent-platform/contracts"
import { Clock, Effect } from "effect"
import { Recorder } from "./services"

// Writing the run record. It is written from inside the activity that did the thing, and a failure to write it fails
// the activity: nothing is carried out that could not be recorded.

/** Longer than any sensible prompt or result, short of what would make a run unreadable or a row huge. */
const MAX_CHARS = 100_000

/** Cut without splitting a character that takes two code units. */
const text = (s: string) =>
  s.length <= MAX_CHARS
    ? s
    : `${s.slice(0, /[\ud800-\udbff]/.test(s.charAt(MAX_CHARS - 1)) ? MAX_CHARS - 1 : MAX_CHARS)}…[cut]`

/** An object as it is kept: whole, or when too large its start as text. */
export const recordedObject = (v: object): Record<string, unknown> => {
  const s = JSON.stringify(v)
  return s.length <= MAX_CHARS ? v as Record<string, unknown> : { truncated: text(s) }
}

export const recordedCall = (c: ModelCall): ModelCall => ({
  ...c,
  system: text(c.system),
  user: text(c.user),
  ...(c.response ? { response: { ...c.response, text: text(c.response.text) } } : {})
})

type Body<E = RunEvent> = E extends unknown ? Omit<E, "id" | "runId" | "ts" | "attempt"> : never

/** Outside an activity (a program run on its own in a test) there is no run to record against. */
export const record = (body: Body) =>
  Effect.gen(function*() {
    const recorder = yield* Recorder
    if (!recorder) return
    const now = yield* Clock.currentTimeMillis
    yield* recorder.write({
      ...body,
      // The same report sent twice has the same id and is stored once.
      id: `${recorder.runId}:${recorder.activityId}:${recorder.attempt}:${body.kind}`,
      runId: recorder.runId,
      ts: new Date(now).toISOString(),
      attempt: recorder.attempt
    } as RunEvent)
  })
