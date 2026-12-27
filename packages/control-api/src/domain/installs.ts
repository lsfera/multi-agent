import type { HostInstall, HostServer } from "@agent-platform/contracts"
import type { Grant, TenantId } from "./types"

// What has become of a grant. An installed server runs on every worker machine of its tenant, for the workers there, and
// the installer of each machine says what it has of the tenant's: the whole of it, each time, so nothing here has to
// follow what went before. How a grant stands is worked out from that at each look, never written into the grant, which
// is the administrator's decision only.

/** What one machine has of a tenant's servers, by the server's id. A machine that has none of them has no entry. */
export interface ToolHost {
  readonly tenant: TenantId
  readonly host: string
  /** For how long nothing was heard of it, by the store's clock. */
  readonly unheardMs: number
  readonly servers: Readonly<Record<string, HostServer>>
}

/** A machine unheard of for this long is taken to be away. Its installer says what it has every 15 s. */
export const AWAY_MS = 60_000
/** And for this long, to be gone: it is forgotten, and nothing waits on it any more. */
export const GONE_MS = 600_000

const isAway = (h: ToolHost) => h.unheardMs > AWAY_MS

/** The machines that said something, each once however many tenants it works for, by name. */
export const machinesOf = (hosts: readonly ToolHost[]) =>
  [...new Set(hosts.map((h) => h.host))].sort().map((id) => {
    const its = hosts.filter((h) => h.host === id)
    // It speaks of its tenants one after another: the last it said is the last that was heard of it.
    const last = its.reduce((a, b) => b.unheardMs < a.unheardMs ? b : a)
    return { id, tenants: its.length, unheardMs: last.unheardMs, away: isAway(last) }
  })

/** What a machine has done about this very decision. What it still has of an earlier one is not it. */
const stateOn = (g: Grant, h: ToolHost): HostInstall | undefined => {
  const had = h.servers[g.serverId]
  if (!had) return undefined
  const { revision, ...state } = had
  return {
    host: h.host,
    ...(revision === g.revision ? state : { phase: "pending", steps: [] }),
    ...(isAway(h) ? { away: true } : {})
  }
}

/** The machines that count: those that are there, or, when none is, all as they were last heard. */
const counting = (hosts: readonly ToolHost[]) => {
  const there = hosts.filter((h) => !isAway(h))
  return there.length > 0 ? there : hosts
}

/**
 * The grant as it stands. One machine that has the server is enough for `ready`: a worker that cannot reach it on its own
 * machine leaves the call to one that can. It has failed when every machine that has tried has failed. A hosted server's
 * grant is as it was given, and so is one that no machine has said anything of.
 */
export const asInstalled = (g: Grant, all: readonly ToolHost[]): Grant => {
  const known = all.filter((h) => h.tenant === g.tenant)
  if (g.hosted || known.length === 0) return g
  const hosts = known.flatMap((h) => stateOn(g, h) ?? [])
  const now = counting(known).flatMap((h) => stateOn(g, h) ?? [])
  const { detail: _, healthy: __, url: ___, ...decided } = g
  const failed = now.find((h) => h.phase === "failed")
  if (g.desired === "removed") {
    return {
      ...decided,
      phase: failed ? "failed" : "pending",
      steps: [],
      hosts,
      ...(failed?.detail ? { detail: failed.detail } : {})
    }
  }
  const first = now.find((h) => h.phase === "ready" && h.healthy !== false) ?? now.find((h) => h.phase === "ready") ??
    now.find((h) => h.phase === "installing") ?? now.find((h) => h.phase === "pending") ?? failed
  if (!first) return { ...decided, phase: "pending", steps: [], hosts }
  const { away: _away, host: _host, ...state } = first
  return { ...decided, ...state, hosts }
}

export const grantsAsInstalled = (grants: readonly Grant[], hosts: readonly ToolHost[]) =>
  grants.map((g) => asInstalled(g, hosts))

/**
 * What a worker asks before it calls a server: whether it is up on the worker's own machine, and there at which address,
 * and whether it is up on another machine that is there.
 */
export const whereItIs = (g: Grant, host: string) => {
  const hosts = g.hosts ?? []
  const up = hosts.filter((h) => h.phase === "ready" && h.healthy !== false && !h.away)
  const url = hosts.find((h) => h.host === host)?.url
  return {
    here: up.some((h) => h.host === host),
    elsewhere: up.some((h) => h.host !== host),
    ...(url === undefined ? {} : { url })
  }
}

/** Removed, and no machine has it any more: the decision is carried out. */
export const isGone = (g: Grant, hosts: readonly ToolHost[]) =>
  g.desired === "removed" && !hosts.some((h) => h.tenant === g.tenant && g.serverId in h.servers)
