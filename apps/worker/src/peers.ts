import { a2aClient, type A2aTask, failureKind, isBusy, isRefusal } from "@agent-platform/arc-a2a"
import { mayCall, type Peer } from "@agent-platform/arc-a2a/peers"
import type { SecretStore } from "@agent-platform/arc-config"
import { PeerFailed, Peers, type PeerTask } from "@agent-platform/arc-runtime"
import { Effect, Layer, Redacted } from "effect"

/** Each request gives up before the activity that makes it does. */
const REQUEST_MS = 20_000

/** A task as written by a model: an object is sent as data, anything else as text. */
const asMessage = (task: string): { data: Record<string, unknown> } | { text: string } => {
  try {
    const value: unknown = JSON.parse(task)
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      return { data: value as Record<string, unknown> }
    }
  } catch {
    // Not JSON: text.
  }
  return { text: task }
}

/** The peers this worker's agents name, called over A2A with the token each gave us. `requestMs`: for tests. */
export const a2aPeers = (
  peers: ReadonlyArray<Peer>,
  secrets: SecretStore,
  internalHosts: ReadonlySet<string>,
  { requestMs = REQUEST_MS }: { requestMs?: number } = {}
) => {
  const byId = new Map(peers.map((p) => [p.id, p]))

  type Client = Awaited<ReturnType<typeof a2aClient>>
  const call = <A>(id: string, use: (client: Client) => Promise<A>) =>
    Effect.gen(function*() {
      const failed = (refused: boolean) => new PeerFailed({ peer: id, refused })
      const peer = byId.get(id)
      if (!peer || !mayCall(peer.card, internalHosts)) return yield* Effect.fail(failed(true))
      const values = yield* secrets.get(peer.secret).pipe(Effect.mapError(() => failed(false)))
      const token = values[0]
      if (!token) {
        yield* Effect.logWarning(`peer ${id}: there is no secret ${peer.secret}`)
        return yield* Effect.fail(failed(false))
      }
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            fetch(input, {
              ...init,
              signal: AbortSignal.any([signal, AbortSignal.timeout(requestMs)])
            })) as typeof fetch
          const connect = () =>
            a2aClient({ cardUrl: peer.card, skill: peer.skill, token: Redacted.value(token), fetchImpl })
          const client = await connect().catch(() => connect()).catch(() => connect())
          return use(client)
        },
        catch: (cause) => cause
      }).pipe(
        // What kind of failure it was is for the operator's log. The run is told only whether the peer itself said no:
        // a request that was lost may have arrived.
        Effect.tapError((cause) => Effect.logWarning(`peer ${id}: ${failureKind(cause)}`)),
        Effect.mapError((cause) => new PeerFailed({ peer: id, refused: isRefusal(cause), busy: isBusy(cause) }))
      )
    })

  /**
   * How a task stands, as the peer says. One that asks a question stands so under our own word: the peer's could be one
   * the workflow takes for how the run ended.
   */
  const plain = (t: A2aTask): PeerTask => ({
    id: t.id,
    state: t.state,
    status: t.state === "input_required" ? t.state : t.status,
    ...(t.output ? { output: t.output } : {})
  })

  /** A request answered with how a task stands. */
  const stands = (id: string, request: (client: Client) => Promise<A2aTask>) => Effect.map(call(id, request), plain)

  return Layer.succeed(Peers, {
    describe: (id) => {
      const p = byId.get(id)
      return p && {
        classification: p.classification,
        capability: p.capability,
        timeoutMs: p.timeoutSeconds * 1000
      }
    },
    send: ({ hops, maxTokens, messageId, peer, task: asked }) =>
      stands(peer, (c) =>
        c.send({
          messageId,
          ...asMessage(asked),
          metadata: { hops, ...(maxTokens === undefined ? {} : { maxTokens }) }
        })),
    get: (peer, id) => stands(peer, (c) => c.get(id)),
    cancel: (peer, id) => stands(peer, (c) => c.cancel(id))
  })
}
