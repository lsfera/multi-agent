// The peers in git (peer-catalog/<id>/peer.json): agents elsewhere that an agent here may ask. The control API reads
// them for what a tenant has and what a release holds, the worker to call them. One written in the console has the same
// shape.
import { Data, Effect, Schema } from "effect"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

export const peersRoot = fileURLToPath(new URL("../../../peer-catalog", import.meta.url))

export class InvalidPeer extends Data.TaggedError("InvalidPeer")<{ readonly peer: string; readonly reason: string }> {
  override get message() {
    return `peer ${this.peer}: ${this.reason}`
  }
}

const Id = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,39}$/))
const Text = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))

export const PeerSchema = Schema.Struct({
  id: Id,
  /** The address of its agent card. */
  card: Text,
  /** The skill the card must offer. */
  skill: Text,
  /**
   * The name of the secret that holds the token they gave us. Its value is never in git. Absent: it is asked without a
   * token, and no request says who asks.
   */
  secret: Schema.optional(Text),
  /** What the model is told it does. */
  description: Text,
  /** Of what may be sent to it, for policy. */
  classification: Schema.Literals(["public", "internal", "confidential", "restricted"]),
  /** What policy knows asking it as. */
  capability: Text,
  /** How long a task may take before we give up and hand it to a person. A day at most. */
  timeoutSeconds: Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 86_400 }))
})
export type Peer = typeof PeerSchema.Type

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"])

/** The host a peer's token may go to, or nothing when the card's address cannot be used at all. */
export const peerHost = (card: string): string | undefined => {
  const url = URL.canParse(card) ? new URL(card) : undefined
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url.hostname
    : undefined
}

/** Without TLS only to this machine, or to a host the operator of this platform named as internal. */
export const mayCall = (card: string, internalHosts: ReadonlySet<string>): boolean => {
  const host = peerHost(card)
  return host !== undefined &&
    (new URL(card).protocol === "https:" || LOOPBACK.has(host) || internalHosts.has(host))
}

const loadPeer = (root: string, id: string) =>
  Effect.gen(function*() {
    const bad = (reason: string) => new InvalidPeer({ peer: id, reason })
    const raw = yield* Effect.tryPromise({
      try: async () => JSON.parse(await readFile(join(root, id, "peer.json"), "utf8")) as unknown,
      catch: () => bad("cannot read peer.json")
    })
    const peer = yield* Schema.decodeUnknownEffect(PeerSchema)(raw, { onExcessProperty: "error" }).pipe(
      Effect.mapError((e) => bad(e.message))
    )
    if (peer.id !== id) return yield* bad("id differs from the folder name")
    if (!peerHost(peer.card)) return yield* bad("card is not an http or https address")
    return peer
  })

/** Every peer under a root: one that cannot be read is an error, not a peer left out. */
export const loadPeers = (root: string) =>
  Effect.gen(function*() {
    const ids = yield* Effect.tryPromise({
      try: async () =>
        (await readdir(root, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort(),
      catch: () => new InvalidPeer({ peer: root, reason: "cannot read the folder of peers (PEER_CATALOG_DIR)" })
    })
    return yield* Effect.forEach(ids, (id) => loadPeer(root, id))
  })
