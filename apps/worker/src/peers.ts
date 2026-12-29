import { a2aClient, type A2aTask, failureKind, isBusy, isRefusal } from "@agent-platform/arc-a2a"
import { mayCall, type Peer } from "@agent-platform/arc-a2a/peers"
import type { SecretStore } from "@agent-platform/arc-config"
import { PeerFailed, Peers, type PeerTask } from "@agent-platform/arc-runtime"
import { Effect, Layer, Redacted } from "effect"

const LIMITS = {
  /** Each request gives up before the activity that makes it does. */
  requestMs: 20_000,
  /**
   * Telling a peer that asked for input to stop, once its answer is known: given up after `cancelMs`, and never later
   * than `sendLeftMs` or `getLeftMs` after the work on it began, so that the answer is not lost with the activity
   * (1 minute for a send, 30 s for a read).
   */
  cancelMs: 5_000,
  sendLeftMs: 50_000,
  getLeftMs: 25_000
}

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

/** The peers this worker's agents name, called over A2A with the token each gave us. `limits`: for tests. */
export const a2aPeers = (
  peers: ReadonlyArray<Peer>,
  secrets: SecretStore,
  internalHosts: ReadonlySet<string>,
  limits: Partial<typeof LIMITS> = {}
) => {
  const { cancelMs, getLeftMs, requestMs, sendLeftMs } = { ...LIMITS, ...limits }
  const byId = new Map(peers.map((p) => [p.id, p]))

  type Client = Awaited<ReturnType<typeof a2aClient>>
  /** `within`: what the requests made from then on must end by, besides their own limit. */
  const call = <A>(id: string, use: (client: Client, within: (limit: AbortSignal) => void) => Promise<A>) =>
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
          let limit: AbortSignal | undefined
          const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            fetch(input, {
              ...init,
              signal: AbortSignal.any([signal, AbortSignal.timeout(requestMs), ...(limit ? [limit] : [])])
            })) as typeof fetch
          const connect = () =>
            a2aClient({ cardUrl: peer.card, skill: peer.skill, token: Redacted.value(token), fetchImpl })
          const client = await connect().catch(() => connect()).catch(() => connect())
          return use(client, (by) => limit = by)
        },
        catch: (cause) => cause
      }).pipe(
        // What kind of failure it was is for the operator's log. The run is told only whether the peer itself said no:
        // a request that was lost may have arrived.
        Effect.tapError((cause) => Effect.logWarning(`peer ${id}: ${failureKind(cause)}`)),
        Effect.mapError((cause) => new PeerFailed({ peer: id, refused: isRefusal(cause), busy: isBusy(cause) }))
      )
    })

  const plain = (t: A2aTask, state: PeerTask["state"], status = t.status): PeerTask => ({
    id: t.id,
    state,
    status,
    ...(t.output ? { output: t.output } : {})
  })

  /**
   * A request answered with how a task stands. No agent of ours can answer a peer's question, so a task that asks one
   * is told to stop, as well as it can be, and has failed, with the question as what it said.
   */
  const stands = (id: string, leftMs: number, request: (client: Client) => Promise<A2aTask>) =>
    Effect.suspend(() => {
      // From before the peer's card is read, which counts against the activity's time too.
      const by = Date.now() + leftMs
      return call(id, async (client, within) => {
        const t = await request(client)
        if (t.state !== "input_required") return { task: plain(t, t.state), told: true }
        within(AbortSignal.timeout(Math.max(0, Math.min(cancelMs, by - Date.now()))))
        const told = await client.cancel(t.id).then(() => true, () => false)
        return { task: plain(t, "failed", "input_required"), told }
      })
    }).pipe(
      // Nothing of what the peer said goes to the log.
      Effect.tap(({ told }) =>
        told ? Effect.void : Effect.logWarning(`peer ${id}: it asks for input and could not be told to stop`)
      ),
      Effect.map(({ task }) => task)
    )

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
      stands(peer, sendLeftMs, (c) =>
        c.send({
          messageId,
          ...asMessage(asked),
          metadata: { hops, ...(maxTokens === undefined ? {} : { maxTokens }) }
        })),
    get: (peer, id) => stands(peer, getLeftMs, (c) => c.get(id)),
    // Told to stop already: however it then stands, there is nothing more to do about it.
    cancel: (peer, id) =>
      call(peer, (c) => c.cancel(id)).pipe(
        Effect.map((t) => plain(t, t.state === "input_required" ? "working" : t.state))
      )
  })
}
