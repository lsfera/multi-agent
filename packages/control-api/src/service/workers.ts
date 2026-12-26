import { canonicalHash } from "@agent-platform/arc-runtime"
import type { TenantId } from "@agent-platform/contracts"
import { Effect, Metric } from "effect"
import { poolsOf } from "../domain/scopes"
import type { ConfigStore, RunStore } from "../store/store"
import { workerGrants } from "./catalog"
import { ControllerTag, ScopesTag, store } from "./core"
import { workerAgentDefinitions } from "./definitions"
import { workerIntegrations } from "./integrations"
import { workerDatabases, workerPeers, workerSkills } from "./sources"

// How many workers there have to be (docs/scaling-plan.md, S5). A tenant's worker on a machine is stopped while there is
// nothing to do, by the machine's installer, which asks here; and a group of machines grows and shrinks by a number that
// is measured here.

/**
 * For an installer: whether the tenant's worker has something to do now. The platform's own record is asked first, as it
 * knows a run at once. Temporal knows the rest: what a schedule began, an answer to a run that waited, a wait that is over.
 */
export const workerHasWork = Effect.fn("api.workerHasWork")(function*(tenant: TenantId) {
  const going = yield* store((s: RunStore) => s.countRunsAtWork(tenant))
  return { atWork: going.size > 0 || (yield* (yield* ControllerTag).hasWaitingWork(tenant)) }
})

/**
 * For an installer: a version of all that a worker reads from here. The worker is what registers an agent as it is
 * after a change, so one that is stopped has to start when this is another. The bindings are part of it, as an agent whose
 * source has no key is served once it has one.
 */
export const workerSources = Effect.fn("api.workerSources")(function*(tenant: TenantId) {
  const read: ReadonlyArray<ReadonlyArray<unknown>> = yield* Effect.all([
    workerAgentDefinitions(tenant),
    workerIntegrations(tenant),
    workerDatabases(tenant),
    workerGrants(tenant),
    workerSkills(tenant),
    workerPeers(tenant),
    store((s: ConfigStore) => s.listBindings(tenant))
  ], { concurrency: 4 })
  // In which order the store gives them is no change.
  return { version: canonicalHash(read.map((list) => list.map(canonicalHash).sort())) }
})

/** What a group of worker machines follows (docs/hosts.md, "More machines for more work"). */
const runsAtWork = (pool: string) =>
  Metric.gauge("agent_platform.pool.runs_at_work", {
    description: "Runs at work of the pool's busiest tenant, a team's members included",
    attributes: { pool }
  })

/**
 * Measures it for every pool. Of its busiest tenant, not of all together: each machine has a worker of every tenant, so
 * what one tenant can do at once is the machines times the calls a worker takes on (WORKER_STEPS). While the store cannot
 * be asked, the number stays what it was: that no answer came is no reason to take machines away.
 */
export const measurePools = Effect.gen(function*() {
  const counts = yield* store((s: RunStore) => s.countRunsAtWork())
  const of = new Map<string, number>(counts)
  for (const [pool, tenants] of poolsOf(yield* ScopesTag)) {
    yield* Metric.update(runsAtWork(pool), Math.max(...tenants.map((t) => of.get(t) ?? 0)))
  }
})
