import {
  a2aClient,
  type A2aTask,
  failureKind,
  isBusy,
  isRefusal,
  PROTOCOL_VERSION,
  readingOf
} from "@agent-platform/arc-a2a"
import { mayCall, type Peer, peerHost } from "@agent-platform/arc-a2a/peers"
import { isPlatformSecret, type SecretStore } from "@agent-platform/arc-config"
import { fetchFailure, guardedFetch, type Network } from "@agent-platform/arc-mcp/outbound"
import { PeerFailed, Peers, type PeerTask } from "@agent-platform/arc-runtime"
import type { CardFailureSchema, ReadCard, ReadCardResult } from "@agent-platform/contracts"
import { Effect, Layer, Redacted } from "effect"

// Agents elsewhere, as a worker reaches them. One of git was reviewed, and is called as the platform's other addresses
// are. One that a tenant admin added in the console was not, nor was the address of a card they ask to be read: those
// reach nothing inside the network but the hosts listed for the worker (REST_INTERNAL_HOSTS), at every request.

/** Each request gives up before the activity that makes it does. */
const REQUEST_MS = 20_000
/** A card is read while a person waits, within the time its activity has. */
const CARD_MS = 10_000
/** What is read of what comes from an address nobody reviewed: a card, and an answer about a task. */
const CARD_BYTES = 256 * 1024
const ANSWER_BYTES = 1024 * 1024

/** A peer, and where it came from: which the worker knows from who gave it the content, not from anything in it. */
export interface AskedPeer {
  readonly peer: Peer
  readonly origin: "git" | "console"
}

/** The value of the secret that holds a peer's token. The platform's own secrets go to nobody, whoever names them. */
const tokenOf = (secrets: SecretStore, name: string) =>
  isPlatformSecret(name)
    ? Effect.succeed(undefined)
    : Effect.map(secrets.get(name), (values) => values[0] ? Redacted.value(values[0]) : undefined)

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

/**
 * The peers this worker's agents name, called over A2A with the token each gave us, or with none for one that has no
 * secret. `requestMs` and `network`: for tests.
 */
export const a2aPeers = (
  peers: ReadonlyArray<AskedPeer>,
  secrets: SecretStore,
  internalHosts: ReadonlySet<string>,
  { network, requestMs = REQUEST_MS }: { network?: Network; requestMs?: number } = {}
) => {
  const byId = new Map(peers.map((p) => [p.peer.id, p]))
  const guarded = guardedFetch(internalHosts, (method) => method === "GET" ? CARD_BYTES : ANSWER_BYTES, network)

  type Client = Awaited<ReturnType<typeof a2aClient>>
  const call = <A>(id: string, use: (client: Client) => Promise<A>) =>
    Effect.gen(function*() {
      const failed = (refused: boolean) => new PeerFailed({ peer: id, refused })
      const found = byId.get(id)
      // The guard of one from the console judges its address at each connection.
      if (!found || (found.origin === "git" && !mayCall(found.peer.card, internalHosts))) {
        return yield* Effect.fail(failed(true))
      }
      const { peer } = found
      const send = found.origin === "git" ? fetch : guarded
      const token = peer.secret === undefined
        ? undefined
        : yield* tokenOf(secrets, peer.secret).pipe(Effect.mapError(() => failed(false)))
      // One with a secret is never asked without it.
      if (peer.secret !== undefined && token === undefined) {
        yield* Effect.logWarning(`peer ${id}: there is no secret ${peer.secret}`)
        return yield* Effect.fail(failed(false))
      }
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const fetchImpl = ((input: Parameters<typeof fetch>[0], init?: RequestInit) =>
            send(input, {
              ...init,
              signal: AbortSignal.any([signal, AbortSignal.timeout(requestMs)])
            })) as typeof fetch
          const connect = () => a2aClient({ cardUrl: peer.card, skill: peer.skill, token, fetchImpl })
          const client = await connect().catch(() => connect()).catch(() => connect())
          return use(client)
        },
        catch: (cause) => cause
      }).pipe(
        // What kind of failure it was is for the operator's log. The run is told only whether the peer itself said no:
        // a request that was lost may have arrived.
        Effect.tapError((cause) => Effect.logWarning(`peer ${id}: ${failureKind(cause)}`)),
        Effect.mapError((cause) =>
          new PeerFailed({
            peer: id,
            // An address inside the network was sent nothing, as much as a peer that said no.
            refused: isRefusal(cause) || fetchFailure(cause).failure === "blocked_address",
            busy: isBusy(cause)
          })
        )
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
      const p = byId.get(id)?.peer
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

/**
 * Reads the card at an address for the person about to add it, as a peer from the console would be read: with the secret
 * or with none, no redirect followed, and no more than a card's size. No task is sent, and what the other side says is in
 * no log and no reason: only in what the card itself is read into. `network`, `requestMs`: for tests.
 */
export const readCard = (
  { internalHosts, network, requestMs = CARD_MS, secrets, tenant }: {
    tenant: string
    secrets: SecretStore
    internalHosts: ReadonlySet<string>
    network?: Network
    requestMs?: number
  }
) => {
  const guarded = guardedFetch(internalHosts, () => CARD_BYTES, network)
  const no = (reason: typeof CardFailureSchema.Type, status?: number): ReadCardResult => ({
    ok: false,
    reason,
    ...(status === undefined ? {} : { status })
  })
  return (call: ReadCard): Effect.Effect<ReadCardResult> =>
    Effect.gen(function*() {
      if (call.tenant !== tenant || peerHost(call.card) === undefined) {
        yield* Effect.logWarning("a card was not read: it was asked for another tenant, or at what is no address")
        return no("failed")
      }
      const token = call.secret === undefined ? undefined : yield* tokenOf(secrets, call.secret).pipe(
        Effect.tapError(() => Effect.logWarning("a card was not read: the secret store did not answer"))
      )
      if (call.secret !== undefined && token === undefined) return no("no_key")
      return yield* Effect.tryPromise({
        try: async (signal) => {
          const answer = await guarded(call.card, {
            headers: {
              accept: "application/json",
              "a2a-version": PROTOCOL_VERSION,
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` })
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(requestMs)])
          })
          if (!answer.ok) return no("refused", answer.status)
          const reading = readingOf(await answer.text(), call.card)
          return reading.ok ? { ...reading, skills: [...reading.skills] } : no(reading.reason)
        },
        catch: fetchFailure
      }).pipe(Effect.catch(({ failure, status }) => Effect.succeed(no(failure, status))))
    }).pipe(Effect.catch(() => Effect.succeed(no("failed"))))
}
