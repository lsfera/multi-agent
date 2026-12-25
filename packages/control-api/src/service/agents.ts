import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import type { Agent, AgentRegistration, TenantId } from "@agent-platform/contracts"
import { Effect, Ref } from "effect"
import { nowIso } from "../domain/clock"
import { BadRequest } from "../domain/errors"
import { canonical } from "../domain/jobs"
import type { User } from "../domain/types"
import { agentVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore, MoveStore } from "../store/store"
import { keepVersion, parse, require_, SchedulesTag, settingsRef, store } from "./core"
import { IngestRegistrationSchema } from "./ingest"
import { reconcileSchedules } from "./jobs"

export const listAgents = Effect.fn("api.listAgents")(function*(user: User) {
  yield* require_(user, "agents/read", settingsRef(user))
  return yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
})

/**
 * A worker announces its agent. Written and audited only when something changed, since workers repeat it. A change can
 * make a job stale, so schedules are checked again; if that fails, the next announcement tries once more. `current`:
 * whether the version it announced is the one that counts; another worker may have a newer one.
 */
export const ingestAgent = Effect.fn("api.ingestAgent")(function*(body: unknown) {
  const registration = yield* parse(IngestRegistrationSchema, body)
  const agent = toAgent(registration)
  // Nothing more is written of a tenant that has moved: a worker still going here serves nobody.
  if ((yield* store((s: MoveStore) => s.getMove(agent.tenant)))?.state === "moved") return { current: false }
  // A worker that has not yet noticed a deletion must not bring the agent back.
  if (agent.source === "console") {
    const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(agent.tenant))
    if (!made.some((d) => d.id === agent.id)) return { current: false }
  }
  const known = (yield* store((s: DefinitionStore) => s.listAgents(agent.tenant))).find((a) => a.id === agent.id)
  // Kept before anything points at it.
  if ((!known || canonical(known) !== canonical(agent)) && registration.spec !== undefined) {
    const spec = yield* Effect.mapError(decodeSpec(registration.spec), (e) => new BadRequest({ reason: e.reason }))
    if (spec.id !== agent.id || specHash(spec) !== agent.specHash) {
      return yield* Effect.fail(new BadRequest({ reason: "the spec does not match its hash" }))
    }
    yield* keepVersion(agent.tenant, "worker", agentVersion(spec))
  }
  const { owed } = yield* SchedulesTag
  const owe = Ref.update(owed, (o) => new Set(o).add(agent.tenant))
  // Owed from the write on, so a repeat still finishes the job if anything below fails; and if the write's answer was
  // lost, as it may have been made.
  const served = { forMs: registration.servedForMs, by: registration.worker }
  const standing = yield* store((s: DefinitionStore) => s.announceAgent(agent, served)).pipe(
    Effect.tapError(() => owe),
    Effect.tap((answer) => answer === "changed" ? owe : Effect.void),
    Effect.uninterruptible
  )
  if (standing === "changed") {
    const ts = yield* nowIso
    yield* store((s: AuditStore) =>
      s.appendTenantAudit(agent.tenant, { ts, step: "agent.registered", outcome: `${agent.id} for ${agent.tenant}` })
    )
  }
  if ((yield* Ref.get(owed)).has(agent.tenant)) yield* reconcileSchedules(agent.tenant)
  return { current: standing !== "older" }
})

/** The registration shape (and the runtime's readonly declaration) as a stored agent, in plain copies. */
export function toAgent(
  { servedForMs: _since, spec: _spec, tenant, worker: _worker, ...d }: Omit<AgentRegistration, "tenant"> & {
    tenant: TenantId
  }
): Agent {
  const tools = d.tools.map((t): Agent["tools"][number] => ({
    ...t,
    summaryFields: t.summaryFields && [...t.summaryFields]
  }))
  return {
    ...d,
    tenant,
    tools,
    limits: { maxSteps: d.limits.maxSteps, approvalTimeoutMs: d.limits.approvalTimeoutMs },
    capabilities: d.capabilities ? [...d.capabilities] : [...new Set(d.tools.map((t) => t.capability))]
  }
}
