import type { Agent } from "@agent-platform/contracts"
import { canonical } from "./jobs"

// Which version of an agent counts when a tenant's workers announce different ones: in a rolling update, and for some
// seconds after a change in the console. Each repeats what it has every few seconds, so without a rule the agent would
// flip between them, and with it the admissions and schedules of its jobs. One place, in plain values: both stores apply
// it, each under a lock of the agent.
//
// The version that a worker began to serve last counts. A worker says for how long it has served its version, and the
// store counts back from its own clock, so the clocks of the workers' machines do not matter. When nobody announces that
// version any more (its host was taken away), another one takes over after a while.

/** What a worker says with a version: for how long it has served it, and which worker it is (a name of its own). */
export interface Served {
  readonly forMs?: number | undefined
  readonly by?: string | undefined
}

/** An agent as it is on record. Times are milliseconds on the store's clock. */
export interface OnRecord {
  readonly agent: Agent
  /** When a worker last began to serve this version. Absent: nobody said. */
  readonly since?: number | undefined
  /** The worker that said so. */
  readonly by?: string | undefined
  /** Since when another version is announced with no word of this one. */
  readonly contestedAt?: number | undefined
}

/** `same`: nothing new. `changed`: this version is on record now. `older`: another one counts. */
export type Standing = "same" | "changed" | "older"

/** Two workers that began this close together began at once: what a request takes on its way must not decide. */
const AT_ONCE_MS = 1_000
/** How long the version on record may go without a word while another one is announced. Each repeats every 15 s. */
export const UNHEARD_MS = 60_000

/** What an announcement does. `keep` is what is on record from now on, absent when nothing is to be written. */
export const announced = (
  known: OnRecord | undefined,
  agent: Agent,
  served: Served,
  now: number
): { readonly standing: Standing; readonly keep?: OnRecord } => {
  const { by, forMs } = served
  const since = forMs === undefined ? undefined : now - forMs
  const changed = { standing: "changed", keep: { agent, since, by } } as const
  if (known === undefined) return changed
  const later = since !== undefined && (known.since === undefined || since > known.since + AT_ONCE_MS)
  if (canonical(known.agent) === canonical(agent)) {
    // A request that took long on its way made its worker's start look later than it was, and the next version could
    // look older for it. That worker's next word corrects it; only another worker's can say that one began later.
    const own = by !== undefined && by === known.by && known.since !== undefined
    const moved = own ? since !== undefined && since < known.since! - AT_ONCE_MS : later
    if (!moved && known.contestedAt === undefined) return { standing: "same" }
    return { standing: "same", keep: moved ? { agent, since, by } : { agent, since: known.since, by: known.by } }
  }
  // Where nobody ever said since when, the last word counts, as it did before workers said so.
  if (later || known.since === undefined) return changed
  if (known.contestedAt === undefined) return { standing: "older", keep: { ...known, contestedAt: now } }
  return now - known.contestedAt >= UNHEARD_MS ? changed : { standing: "older" }
}
