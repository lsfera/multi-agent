import { loadPeers, type Peer } from "@agent-platform/arc-a2a/peers"
import { Effect } from "effect"
import { Unavailable } from "../domain/errors"

// The peers in git (peer-catalog/<id>/peer.json), as the API needs them: which a tenant has (scopes.json `peers`), and
// the version a release that asks one is held to.

/** What the API knows of the peers. Tests supply their own. */
export interface PeerCatalog {
  list(): readonly Peer[]
}

export const noPeers: PeerCatalog = { list: () => [] }

/** Reads the folder once, at startup: a bad peer stops the API, as a bad data source does. */
export const loadPeerCatalog = (root: string) =>
  loadPeers(root).pipe(
    Effect.map((peers) => ({ list: () => peers }) satisfies PeerCatalog),
    Effect.mapError((e) => new Unavailable({ cause: e.message }))
  )
