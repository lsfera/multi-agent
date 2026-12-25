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
  "stripe-signature",
  "user-agent",
  "x-signature-256",
  "x-timestamp"
]
const ANSWERED = ["a2a-version", "content-type", "retry-after", "www-authenticate"]
/** Marks a call that was passed on: two installations that each take the other for the new one stop there. */
const PASSED = "x-passed-on"
const MAX_ANSWER = 1024 * 1024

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
}

export const passOn = async (c: Context, { body, saying, seconds, to }: PassedOn): Promise<Response> => {
  if (c.req.header(PASSED)) return away(c)
  const headers = new Headers({ [PASSED]: "1" })
  for (const name of SENT) {
    const value = c.req.header(name)
    if (value !== undefined) headers.set(name, value)
  }
  const { pathname, search } = new URL(c.req.url)
  try {
    const answer = await fetch(`${to.replace(/\/+$/, "")}${pathname}${search}`, {
      method: c.req.method,
      headers,
      body: body ?? null,
      redirect: "error",
      signal: AbortSignal.timeout(seconds * 1000)
    })
    const text = await readCapped(answer, MAX_ANSWER)
    if (text === "too_large") return away(c)
    const back = new Headers()
    for (const name of ANSWERED) {
      const value = answer.headers.get(name)
      if (value !== null) back.set(name, value)
    }
    return new Response(saying && answer.ok ? saying(text) : text, { status: answer.status, headers: back })
  } catch {
    return away(c)
  }
}
