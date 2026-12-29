import type { Context } from "hono"
import { readCapped } from "../domain/input"

// A tenant that has moved is called at its old address for a while: webhooks and other agents know no other. Such a call
// goes on to where the tenant works now as it came, its signature or token with it, and the answer comes back. Whether
// the caller is who it says is for the other installation to say: this one looks at nothing.

/** What a webhook's sender or a calling agent says besides its body, and what an answer says to them. */
const SENT = [
  "accept",
  "a2a-version",
  "authorization",
  "content-type",
  "if-none-match",
  "stripe-signature",
  "user-agent",
  "x-signature-256",
  "x-timestamp"
]
// The `etag` of a card is the other side's, of the card as it said it, and what goes back is said otherwise (`saying`).
// It still tells apart what the caller gets: at one address the change is the same each time, so the two change together.
const ANSWERED = [
  "a2a-version",
  "cache-control",
  "content-type",
  "etag",
  "retry-after",
  "vary",
  "www-authenticate"
]
/** Marks a call that was passed on: two installations that each take the other for the new one stop there. */
const PASSED = "x-passed-on"
const MAX_ANSWER = 1024 * 1024
/** How long a call that is to be cut by a stop still has: one that would be answered in a moment is not lost. */
const STOP_GRACE_MS = 5_000

const away = (c: Context) => {
  c.header("retry-after", "30")
  return c.json({ error: "temporarily unavailable" }, 503)
}

export interface PassedOn {
  /** The address of the other installation. */
  readonly to: string
  readonly seconds: number
  /** What was read of this call's body, for a call that has one. */
  readonly body?: string | undefined
  /** What of a good answer has to be said otherwise here. */
  readonly saying?: ((text: string) => string) | undefined
  /**
   * For a call that may be held long, as an A2A one is: it ends when its caller goes away (`gone`), and a few seconds
   * after this instance is told to stop (`stopping`). The caller is then asked to come back: a repeat of the same
   * `messageId` is safe, as it is the same task.
   */
  readonly cut?: { readonly gone: AbortSignal; readonly stopping?: AbortSignal | undefined } | undefined
}

/** The signal of a call that `cut` ends, and `done` to let go of what it listens to once the call is over. */
const endedBy = ({ gone, stopping }: NonNullable<PassedOn["cut"]>) => {
  const stopped = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    timer = setTimeout(() => stopped.abort(), STOP_GRACE_MS)
  }
  if (stopping?.aborted) stop()
  else stopping?.addEventListener("abort", stop, { once: true })
  return {
    signals: [gone, stopped.signal],
    done: () => {
      stopping?.removeEventListener("abort", stop)
      clearTimeout(timer)
    }
  }
}

export const passOn = async (c: Context, { body, cut, saying, seconds, to }: PassedOn): Promise<Response> => {
  if (c.req.header(PASSED)) return away(c)
  const headers = new Headers({ [PASSED]: "1" })
  for (const name of SENT) {
    const value = c.req.header(name)
    if (value !== undefined) headers.set(name, value)
  }
  const { pathname, search } = new URL(c.req.url)
  const ends = cut && endedBy(cut)
  try {
    const answer = await fetch(`${to.replace(/\/+$/, "")}${pathname}${search}`, {
      method: c.req.method,
      headers,
      body: body ?? null,
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(seconds * 1000), ...(ends?.signals ?? [])])
    })
    const text = await readCapped(answer, MAX_ANSWER)
    if (text === "too_large") return away(c)
    const back = new Headers()
    for (const name of ANSWERED) {
      const value = answer.headers.get(name)
      if (value !== null) back.set(name, value)
    }
    // "Not modified" has no body.
    const said = answer.status === 304 ? null : saying && answer.ok ? saying(text) : text
    return new Response(said, { status: answer.status, headers: back })
  } catch {
    return away(c)
  } finally {
    ends?.done()
  }
}
