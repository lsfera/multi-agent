import type { ModelCall, RunEvent } from "@agent-platform/contracts"
import { Clock, Effect, Ref, Schedule } from "effect"
import { RecordFailed, type ReportFailed } from "./errors"
import { Recorder } from "./services"
import { cutAt } from "./text"
import type { RunEventBody } from "./types"

// Writing the run record. It is written from inside the activity that did the thing, and a failure to write it fails
// the activity: nothing is carried out that could not be recorded.

/** Longer than any sensible prompt or result, short of what would make a run unreadable or a row huge. */
const MAX_CHARS = 100_000

const text = (s: string) => s.length <= MAX_CHARS ? s : `${cutAt(s, MAX_CHARS)}…[cut]`

/** An object as it is kept: whole, or when too large its start as text. */
export const recordedObject = (v: Readonly<Record<string, unknown>>): Record<string, unknown> => {
  const s = JSON.stringify(v)
  return s.length <= MAX_CHARS ? { ...v } : { truncated: text(s) }
}

export const recordedCall = (c: ModelCall): ModelCall => ({
  ...c,
  system: text(c.system),
  user: text(c.user),
  ...(c.response ? { response: { ...c.response, text: text(c.response.text) } } : {})
})

/** Writes one entry with the recorder the running activity was given. */
export const record = (body: RunEventBody) => Effect.flatMap(Recorder, (recorder) => recorder.write(body))

/**
 * The recorder of one activity attempt. Entries are numbered in the order it writes them, so two of the same kind are
 * two entries, while the same entry sent twice (a retried request) keeps its id and is stored once.
 */
export const recorderFor = (at: {
  runId: string
  activityId: string
  attempt: number
  write: (e: RunEvent) => Effect.Effect<void, ReportFailed>
  /** Keep an entry that is refused, and send it again for some 40 s: for what was paid for, as a model's answer is. */
  patient?: boolean
}) =>
  Effect.map(Ref.make(0), (count) => ({
    write: (body: RunEventBody) =>
      Effect.gen(function*() {
        const n = yield* Ref.getAndUpdate(count, (k) => k + 1)
        const now = yield* Clock.currentTimeMillis
        const event = {
          ...body,
          id: `${at.runId}:${at.activityId}:${at.attempt}:${n}`,
          runId: at.runId,
          ts: new Date(now).toISOString(),
          attempt: at.attempt
        } satisfies RunEvent
        const written = at.patient
          ? at.write(event).pipe(Effect.retry({ schedule: Schedule.spaced("2 seconds"), times: 20 }))
          : at.write(event)
        yield* written.pipe(Effect.mapError((e) => new RecordFailed({ cause: e.cause })))
      })
  }))
