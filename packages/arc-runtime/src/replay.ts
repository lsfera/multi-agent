// Effect-free: the workflow imports this file, so it must stay plain TypeScript.
import type { RecordedCall, Recording } from "@agent-platform/contracts"

// How a test's run is answered from its recording: a call by its tool and arguments, the person's replies in order, an
// approval as it was decided. Pure and deterministic, so the workflow can use it.

/** JSON with keys in order, so the same arguments read the same whichever order a model wrote them in. */
export const canonical = (v: unknown): string => {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`
  if (v !== null && typeof v === "object") {
    const entries = Object.entries(v).filter(([, x]) => x !== undefined).sort((
      [a],
      [b]
    ) => (a < b ? -1 : a > b ? 1 : 0))
    return `{${entries.map(([k, x]) => `${JSON.stringify(k)}:${canonical(x)}`).join(",")}}`
  }
  return JSON.stringify(v) ?? "null"
}

const key = (tool: string, args: unknown) => `${tool} ${canonical(args)}`

/**
 * The recorded answer to a call. The nth time a run makes the same call it gets the nth answer recorded for it, or the
 * last one once those run out. `seen` counts the calls made so far, by the caller.
 */
export const recordedAnswer = (
  recording: Recording,
  seen: Map<string, number>,
  tool: string,
  args: unknown
): RecordedCall | undefined => {
  const k = key(tool, args)
  const matches = recording.calls.filter((c) => key(c.tool, c.args) === k)
  if (matches.length === 0) return undefined
  const n = seen.get(k) ?? 0
  seen.set(k, n + 1)
  return matches[Math.min(n, matches.length - 1)]
}

/** How a call that needed approval was decided, or nothing when the recording has no decision for it. */
export const recordedDecision = (recording: Recording, tool: string, args: unknown): boolean | undefined =>
  recording.approvals.find((a) => key(a.tool, a.args) === key(tool, args))?.approved
