import { Duration, Effect, Layer, Option, Stream } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { Reactivity } from "effect/reactivity"
import { Token } from "./Api"
import { type Topic, TOPICS } from "./queries"

/**
 * Live updates: one server-sent-events stream for as long as someone is signed in. An event carries only a topic,
 * never data; the queries of that topic are read again through the API, which authorizes every read. After a
 * (re)connect every topic is read again, for what was missed while away.
 */

const isTopic = (word: string): word is Topic => (TOPICS as ReadonlyArray<string>).includes(word)

/** The topics a stream's lines announce: `event: ready` means all of them, `event: changed` the one in its `data`. */
export const topicsOf = <E, R>(lines: Stream.Stream<string, E, R>): Stream.Stream<ReadonlyArray<Topic>, E, R> =>
  lines.pipe(
    Stream.mapAccum(() => "", (event: string, line: string): readonly [string, ReadonlyArray<ReadonlyArray<Topic>>] => {
      if (line.startsWith("event: ")) {
        const name = line.slice(7).trim()
        return [name, name === "ready" ? [TOPICS] : []]
      }
      if (line.startsWith("data: ") && event === "changed") {
        const word = line.slice(6).trim()
        return [event, isTopic(word) ? [[word]] : []]
      }
      // A blank line ends the frame.
      return [line === "" ? "" : event, []]
    })
  )

/** How long to wait before connecting again: from half a second, doubling, never more than 15 seconds. */
const FIRST = Duration.millis(500)
const LONGEST = Duration.seconds(15)

export const LiveUpdates = Layer.effectDiscard(Effect.gen(function*() {
  const client = yield* HttpClient.HttpClient
  const token = yield* Token
  const reactivity = yield* Reactivity.Reactivity

  /** One connection, until the server closes it. True when it was answered, so the wait starts short again. */
  const listen = (bearer: string) =>
    client.execute(HttpClientRequest.get("/api/events").pipe(HttpClientRequest.bearerToken(bearer))).pipe(
      Effect.flatMap((response) =>
        response.status === 200
          ? topicsOf(Stream.splitLines(Stream.decodeText(response.stream))).pipe(
            Stream.runForEach((topics) => reactivity.invalidate(topics)),
            Effect.as(true)
          )
          : Effect.succeed(false)
      ),
      Effect.catch(() => Effect.succeed(false))
    )

  const follow = (bearer: string): Effect.Effect<never> => {
    const loop = (wait: Duration.Duration): Effect.Effect<never> =>
      listen(bearer).pipe(
        Effect.flatMap((answered) => {
          const next = answered ? FIRST : Duration.min(Duration.times(wait, 2), LONGEST)
          return Effect.sleep(answered ? FIRST : wait).pipe(Effect.andThen(loop(next)))
        })
      )
    return loop(FIRST)
  }

  // A new token (signing in, out, or as someone else) ends the connection and opens the next one.
  yield* token.changes.pipe(
    Stream.switchMap((current) =>
      Option.match(current, { onNone: () => Stream.empty, onSome: (t) => Stream.fromEffect(follow(t)) })
    ),
    Stream.runDrain,
    Effect.forkScoped
  )
}))
