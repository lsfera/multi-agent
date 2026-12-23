import { decodeSpec, specHash } from "@agent-platform/arc-llm"
import type { Agent, AgentRegistration, TenantId } from "@agent-platform/contracts"
import { Effect, Ref } from "effect"
import { nowIso } from "../domain/clock"
import { BadRequest } from "../domain/errors"
import { canonical } from "../domain/jobs"
import type { User } from "../domain/types"
import { agentVersion } from "../domain/versions"
import type { AuditStore, DefinitionStore } from "../store/store"
import { keepVersion, parse, require_, SchedulesTag, settingsRef, store } from "./core"
import { IngestRegistrationSchema } from "./ingest"
import { reconcileSchedules } from "./jobs"

export const listAgents = Effect.fn("api.listAgents")(function*(user: User) {
  yield* require_(user, "agents/read", settingsRef(user))
  return yield* store((s: DefinitionStore) => s.listAgents(user.tenant))
})

/**
 * A worker announces its agent. Written and audited only when something changed, since workers repeat it. A change can
 * make a job stale, so schedules are checked again; if that fails, the next announcement tries once more.
 */
export const ingestAgent = Effect.fn("api.ingestAgent")(function*(body: unknown) {
  const registration = yield* parse(IngestRegistrationSchema, body)
  const agent = toAgent(registration)
  // A worker that has not yet noticed a deletion must not bring the agent back.
  if (agent.source === "console") {
    const made = yield* store((s: DefinitionStore) => s.listAgentDefinitions(agent.tenant))
    if (!made.some((d) => d.id === agent.id)) return
  }
  const known = (yield* store((s: DefinitionStore) => s.listAgents(agent.tenant))).find((a) => a.id === agent.id)
  const changed = !known || canonical(known) !== canonical(agent)
  const { owed } = yield* SchedulesTag
  if (changed) {
    if (registration.spec !== undefined) {
      const spec = yield* Effect.mapError(decodeSpec(registration.spec), (e) => new BadRequest({ reason: e.reason }))
      if (spec.id !== agent.id || specHash(spec) !== agent.specHash) {
        return yield* Effect.fail(new BadRequest({ reason: "the spec does not match its hash" }))
      }
      yield* keepVersion(agent.tenant, "worker", agentVersion(spec))
    }
    // Before the write, so a repeat still finishes the job if anything below fails.
    yield* Ref.update(owed, (o) => new Set(o).add(agent.tenant))
    yield* store((s: DefinitionStore) => s.upsertAgent(agent))
    const ts = yield* nowIso
    yield* store((s: AuditStore) =>
      s.appendAudit({ runId: "-", ts, step: "agent.registered", outcome: `${agent.id} for ${agent.tenant}` })
    )
  }
  if (changed || (yield* Ref.get(owed)).has(agent.tenant)) yield* reconcileSchedules(agent.tenant)
})

/** The registration shape (and the runtime's readonly declaration) as a stored agent, in plain copies. */
export function toAgent({ tenant, spec: _, ...d }: Omit<AgentRegistration, "tenant"> & { tenant: TenantId }): Agent {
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
