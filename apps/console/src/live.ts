// Live updates: one fetch-based server-sent-events connection shared by every view (fetch, not EventSource, so the
// bearer token can be sent). Events carry only a topic; views re-read through the API. Reconnects with a capped backoff.
import { currentToken } from "./api"

export type Topic = "runs" | "approvals" | "agents" | "settings" | "jobs" | "config" | "plugins" | "integrations"
type Listener = (t: Topic) => void

const listeners = new Set<Listener>()
let abort: AbortController | undefined

async function connect(signal: AbortSignal) {
  let delay = 500
  while (!signal.aborted) {
    try {
      const token = currentToken()
      if (!token) return
      const res = await fetch("/api/events", { headers: { authorization: `Bearer ${token}` }, signal })
      if (!res.ok || !res.body) throw new Error(String(res.status))
      delay = 500
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
      let buf = ""
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += value
        let i: number
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          if (frame.includes("event: ready")) {
            for (
              const t of [
                "runs",
                "approvals",
                "agents",
                "settings",
                "jobs",
                "config",
                "plugins",
                "integrations"
              ] as const
            ) {
              listeners.forEach((l) => l(t)) // after a (re)connect, catch up on anything missed
            }
          }
          const m = /event: changed\ndata: (\w+)/.exec(frame)
          if (m) listeners.forEach((l) => l(m[1] as Topic))
        }
      }
    } catch { /* fall through to retry */ }
    if (signal.aborted) return
    await new Promise((r) => setTimeout(r, delay))
    delay = Math.min(delay * 2, 15_000)
  }
}

/** Subscribes; the connection opens with the first listener and closes with the last. */
export function subscribe(listener: Listener): () => void {
  listeners.add(listener)
  if (!abort) {
    abort = new AbortController()
    void connect(abort.signal)
  }
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) {
      abort?.abort()
      abort = undefined
    }
  }
}
