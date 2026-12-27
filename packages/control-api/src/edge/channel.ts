import { requireSecret, type SecretStore } from "@agent-platform/arc-config"
import { Effect, Redacted } from "effect"
import { type Channels, NotTold } from "../service"

/** How long a channel may take to answer. */
const PATIENCE_MS = 5_000

/** What went wrong, in a word that does not hold the address: a failed `fetch` names the host in its message. */
const wordFor = (e: unknown): string => {
  const { cause, name } = e as { cause?: { code?: unknown }; name?: unknown }
  return typeof cause?.code === "string" ? cause.code : name === "TimeoutError" ? "no answer in time" : "not reached"
}

/**
 * Chat channels that take `{"text": "…"}`: Slack, Mattermost and Google Chat do. The address is read again for each
 * message, so another one holds at once. It is the operator's to set, and a redirect to somewhere else is not followed.
 */
export const chatChannels = (secrets: SecretStore): Channels => ({
  say: Effect.fn("channel.say")(function*(secret, text) {
    const address = yield* requireSecret(secrets, secret).pipe(
      Effect.mapError((e) =>
        new NotTold({ reason: e._tag === "SecretMissing" ? "it is not set" : "it cannot be read" })
      )
    )
    const url = URL.parse(Redacted.value(address).trim())
    if (url === null || !["http:", "https:"].includes(url.protocol)) {
      return yield* Effect.fail(new NotTold({ reason: "it is not an address" }))
    }
    const status = yield* Effect.tryPromise({
      try: async (signal) => {
        const answer = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          redirect: "manual",
          signal: AbortSignal.any([signal, AbortSignal.timeout(PATIENCE_MS)])
        })
        await answer.body?.cancel()
        return answer.status
      },
      catch: (e) => new NotTold({ reason: wordFor(e) })
    })
    if (status < 200 || status > 299) {
      return yield* Effect.fail(new NotTold({ reason: `the channel answered ${status}` }))
    }
  })
})
