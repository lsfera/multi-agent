import { type Peer, peerHost } from "@agent-platform/arc-a2a/peers"
import { PeerDraftSchema, type PeersView, ReadCardRequestSchema, type TenantId } from "@agent-platform/contracts"
import { Effect } from "effect"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { cardProblem, MAX_TENANT_PEERS, peerProblem } from "../domain/definition-rules"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import type { User } from "../domain/types"
import { peerVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore, PeerDefinition } from "../store/store"
import { holdings, usersOf } from "./checks"
import { allowed, ControllerTag, keepVersion, oneAtATime, parse, PeersTag, require_, ScopesTag, store } from "./core"
import { keysOf, permitted } from "./integrations"
import { thenSchedules } from "./jobs"
import { tenantPeerList } from "./sources"

// Remote agents: agents elsewhere that a tenant's agents may ask over A2A (`peers` in a spec). Those of git are listed
// beside the ones its administrator adds here by the address of their card. A secret goes only where the operator let it
// (scopes.json `apiKeys`), and a card is read by a worker of the tenant, never here. What is read or saved is not
// trusted: the worker holds such an address to what is outside the network, at every call (apps/worker, `peers.ts`).

const ref = (user: User, id: string): ResourceRef => ({ type: "Peer", id, tenant: user.tenant })

const audit = (user: User, what: string, ts: string) =>
  store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, { ts, step: "peer", outcome: `${user.tenant} ${what} by ${user.id}` })
  )

const bad = (reason: string) => Effect.fail(new BadRequest({ reason }))
const conflict = (reason: string) => Effect.fail(new Conflict({ reason }))

const added = (tenant: TenantId) => store((s: DefinitionStore) => s.listPeerDefinitions(tenant))

/** Is this id one of the git peers the tenant has? */
const givenFromGit = (tenant: TenantId, id: string) =>
  Effect.gen(function*() {
    const given = (yield* ScopesTag).tenants[tenant]?.peers ?? []
    return given.includes(id) && (yield* PeersTag).list().some((p) => p.id === id)
  })

/** A secret is sent nowhere the operator did not allow it. */
const requirePermitted = (tenant: TenantId, card: string, secret: string | undefined) =>
  Effect.gen(function*() {
    if (secret === undefined) return
    const host = peerHost(card) ?? ""
    if (!permitted(yield* keysOf(tenant), secret, host)) {
      return yield* bad(`this secret may not be sent to ${host}`)
    }
  })

export const listPeers = Effect.fn("api.listPeers")(function*(user: User) {
  yield* require_(user, "peers/read", ref(user, "-"))
  const held = yield* holdings(user.tenant)
  const { madePeers, peers, scopes } = held.inputs
  return {
    peers: tenantPeerList(user.tenant, scopes, peers, madePeers).map(({ peer, origin, ready, definition }) => {
      const { capability: _, ...draft } = peer
      return {
        ...draft,
        host: peerHost(peer.card) ?? "",
        origin,
        ready,
        version: peerVersion(peer).hash,
        usedBy: usersOf(held, (a) => a.peers.includes(peer.id)),
        ...(definition ? { createdBy: definition.createdBy } : {}),
        ...(definition?.updatedBy ? { updatedBy: definition.updatedBy } : {})
      }
    }).sort((a, b) => a.id.localeCompare(b.id)),
    canCreate: yield* allowed(user, "peers/write", ref(user, "-")),
    keys: yield* keysOf(user.tenant)
  } satisfies PeersView
})

/** A peer as the form sent it: within limits, and its secret one that may be sent to the card's host. */
const checkedPeer = (tenant: TenantId, body: unknown) =>
  Effect.gen(function*() {
    const q = yield* parse(PeerDraftSchema, body)
    const draft = { ...q, card: q.card.trim(), skill: q.skill.trim(), description: q.description.trim() }
    const problem = peerProblem(draft)
    if (problem) return yield* bad(problem)
    yield* requirePermitted(tenant, draft.card, draft.secret)
    const { secret, ...rest } = draft
    // One asked without a secret has none, not an empty one: its version is of what is there.
    return { ...rest, ...(secret === undefined ? {} : { secret }), capability: `${rest.id}.ask` } satisfies Peer
  })

export const createPeer = Effect.fn("api.createPeer")(
  function*(user: User, body: unknown) {
    yield* require_(user, "peers/write", ref(user, "-"))
    const peer = yield* checkedPeer(user.tenant, body)
    // One the tenant does not have too: an operator who gives it later would otherwise change whom its agents ask.
    if ((yield* PeersTag).list().some((p) => p.id === peer.id)) {
      return yield* conflict("a remote agent in git has this id")
    }
    const taken = "a remote agent with this id already exists"
    const has = yield* added(user.tenant)
    if (has.some((d) => d.id === peer.id)) return yield* conflict(taken)
    if (has.length >= MAX_TENANT_PEERS) return yield* bad(`no more than ${MAX_TENANT_PEERS} remote agents`)
    const version = peerVersion(peer)
    yield* keepVersion(user.tenant, user.id, version)
    const at = yield* nowIso
    const made: PeerDefinition = { tenant: user.tenant, id: peer.id, peer, createdBy: user.id, createdAt: at }
    if (!(yield* store((s: DefinitionStore) => s.insertPeerDefinition(made)))) return yield* conflict(taken)
    yield* audit(user, `remote agent ${peer.id} added (${saidOf(peer)}, ${version.hash})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

/** What the audit says of one: where it is and which secret is sent, never what was written about it. */
const saidOf = (p: { readonly card: string; readonly secret?: string | undefined }) =>
  `${peerHost(p.card)}, ${p.secret === undefined ? "no key" : `key ${p.secret}`}`

/** Saves one again under its id: a new version, so admissions of jobs whose agent names it are stale at once. */
export const updatePeer = Effect.fn("api.updatePeer")(
  function*(user: User, id: string, body: unknown) {
    yield* require_(user, "peers/write", ref(user, id))
    const peer = yield* checkedPeer(user.tenant, body)
    if (peer.id !== id) return yield* bad("the id cannot change: add another remote agent instead")
    if (yield* givenFromGit(user.tenant, id)) return yield* conflict("a remote agent in git has this id")
    const saved = (yield* added(user.tenant)).find((d) => d.id === id)
    if (!saved) return yield* Effect.fail(new NotFound())
    const version = peerVersion(peer)
    if (peerVersion(saved.peer).hash === version.hash) return { ok: true }
    yield* keepVersion(user.tenant, user.id, version)
    const at = yield* nowIso
    if (
      !(yield* store((s: DefinitionStore) =>
        s.updatePeerDefinition({ ...saved, peer, updatedBy: user.id, updatedAt: at })
      ))
    ) {
      return yield* Effect.fail(new NotFound()) // deleted meanwhile
    }
    yield* audit(user, `remote agent ${id} changed (${saidOf(peer)}, ${version.hash})`, at)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

export const deletePeer = Effect.fn("api.deletePeer")(
  function*(user: User, id: string) {
    yield* require_(user, "peers/write", ref(user, id))
    const inGit = yield* givenFromGit(user.tenant, id)
    if (!(yield* added(user.tenant)).some((d) => d.id === id)) {
      return yield* inGit ? conflict("this remote agent is defined in git") : Effect.fail(new NotFound())
    }
    // Unless a peer in git has taken the id over, an agent that names it would not be served without it.
    if (!inGit) {
      const asker = usersOf(yield* namedBy(user.tenant), (a) => a.peers.includes(id))[0]
      if (asker !== undefined) {
        return yield* conflict(`${asker} asks this remote agent: take it out of the agent first`)
      }
    }
    yield* store((s: DefinitionStore) => s.deletePeerDefinition(user.tenant, id))
    yield* audit(user, `remote agent ${id} deleted`, yield* nowIso)
    return { ok: true }
  },
  oneAtATime,
  thenSchedules
)

/** What says who names a peer: the agents saved here, and those a worker registered. */
const namedBy = (tenant: TenantId) =>
  Effect.gen(function*() {
    const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(tenant))
    return { made: made.map((d) => d.spec), registered: yield* store((s: DefinitionStore) => s.listAgents(tenant)) }
  })

/**
 * Has a worker of the tenant read the card at an address, and answers what it offers or why not. It sends no task and
 * saves nothing. Of it the audit has the host and the secret's name only: an address may carry words of its writer.
 */
export const readCard = Effect.fn("api.readCard")(function*(user: User, body: unknown) {
  yield* require_(user, "peers/write", ref(user, "-"))
  const q = yield* parse(ReadCardRequestSchema, body)
  const card = q.card.trim()
  const problem = cardProblem(card)
  if (problem) return yield* bad(problem)
  yield* requirePermitted(user.tenant, card, q.secret)
  const asked = { tenant: user.tenant, card, ...(q.secret === undefined ? {} : { secret: q.secret }) }
  yield* audit(user, `read the card of a remote agent at ${saidOf(asked)}`, yield* nowIso)
  const controller = yield* ControllerTag
  return yield* controller.readCard(asked)
})
