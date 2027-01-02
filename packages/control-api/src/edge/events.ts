import { RunIdSchema, type TenantId } from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { isEnded } from "../domain/run"
import type { Agent, Approval, AuditEntry, JobAdmission, Run, TenantSettings } from "../domain/types"
import type { Store } from "../store/store"

// Live updates. A change event says only "something of this kind changed in your tenant": no data travels on the
// stream, so the console re-reads through the normal API and Cedar still authorizes every byte it sees.

export type Topic =
  | "runs"
  | "approvals"
  | "agents"
  | "settings"
  | "jobs"
  | "config"
  | "plugins"
  | "integrations"
  | "packs"

export const ALL_TOPICS: ReadonlyArray<Topic> = [
  "runs",
  "approvals",
  "agents",
  "settings",
  "jobs",
  "config",
  "plugins",
  "integrations",
  "packs"
]

/** What an installed pack shows up under. */
const PACK_TOPICS: ReadonlyArray<Topic> = ["packs", "integrations", "agents", "jobs"]

/** Where changes are said and heard. In-process (`ChangeHub`), or across API instances (`PgChangeBus`, edge/pg-bus.ts). */
export interface ChangeBus {
  subscribe(tenant: TenantId, listener: (t: Topic) => void): () => void
  publish(tenant: TenantId, topic: Topic): void
  /** Tells the other instances to look for events to deliver. Only a bus that reaches other instances has it. */
  nudge?(): void
  /** What to do when another instance nudges. */
  onNudge?(listener: () => void): void
}

/** In-process fan-out per tenant. */
export class ChangeHub implements ChangeBus {
  private readonly listeners = new Map<TenantId, Set<(t: Topic) => void>>()

  subscribe(tenant: TenantId, listener: (t: Topic) => void): () => void {
    const set = this.listeners.get(tenant) ?? new Set()
    set.add(listener)
    this.listeners.set(tenant, set)
    // A stream is taken off twice, when it is aborted and when its handler ends: by the second time the tenant may
    // have a new set of listeners, which is not this one's to remove.
    return () => {
      set.delete(listener)
      if (set.size === 0 && this.listeners.get(tenant) === set) this.listeners.delete(tenant)
    }
  }

  publish(tenant: TenantId, topic: Topic): void {
    for (const l of [...(this.listeners.get(tenant) ?? [])]) {
      try {
        l(topic)
      } catch { /* one broken subscriber must not stop the others */ }
    }
  }

  /** Says every topic changed to everyone listening: after a gap in what was heard, a re-read finds what was missed. */
  refreshAll(): void {
    for (const tenant of [...this.listeners.keys()]) for (const topic of ALL_TOPICS) this.publish(tenant, topic)
  }
}

/** The run an audit entry or a record names; an id that cannot be a run id names none. */
const runOf = (inner: Store, raw: string) =>
  Option.match(Schema.decodeUnknownOption(RunIdSchema)(raw), {
    onNone: () => Effect.succeed(undefined),
    onSome: (id) => inner.getRun(id)
  })

/** Store decorator: publishes after a write succeeded (and, for compare-and-set, only when it took effect). */
export function withChangeEvents(inner: Store, hub: ChangeBus): Store {
  const after = <A>(e: Effect.Effect<A, any>, notify: (a: A) => void) =>
    Effect.tap(e, (a) => Effect.sync(() => notify(a)))
  const runsChanged = (e: AuditEntry) =>
    Effect.flatMap(runOf(inner, e.runId), (run) =>
      Effect.sync(() => {
        if (run) hub.publish(run.tenant, "runs")
      })).pipe(Effect.ignore)
  return {
    ...inner,
    listRuns: (t, page) => inner.listRuns(t, page),
    getRun: (id) => inner.getRun(id),
    listA2aTasks: (q) => inner.listA2aTasks(q),
    insertRunIfAbsent: (r: Run) =>
      after(inner.insertRunIfAbsent(r), (inserted) => inserted && hub.publish(r.tenant, "runs")),
    // A test is a trial, and the jobs show its result: when one ends it is under "jobs" too. Not every run that ends:
    // reading the jobs is costly, and a busy hook job ends many.
    upsertRun: (r: Run) =>
      after(inner.upsertRun(r), (written) => {
        if (!written) return
        hub.publish(r.tenant, "runs")
        if (r.trial && isEnded(r.status)) hub.publish(r.tenant, "jobs")
      }),
    listAudit: (id) => inner.listAudit(id),
    // an audit entry belongs to a run, and the run knows its tenant
    appendAudit: (e: AuditEntry) => after(inner.appendAudit(e), () => {}).pipe(Effect.tap(() => runsChanged(e))),
    appendTenantAudit: (t, e) => inner.appendTenantAudit(t, e),
    appendAuditOnce: (e: AuditEntry) =>
      inner.appendAuditOnce(e).pipe(Effect.tap((wrote) => wrote ? runsChanged(e) : Effect.void)),
    claimWrite: (w) => inner.claimWrite(w), // nothing the console shows
    completeWrite: (t, k, r) => inner.completeWrite(t, k, r),
    listRunEvents: (id) => inner.listRunEvents(id),
    listRunInputs: (ids) => inner.listRunInputs(ids),
    appendRunEvent: (e) =>
      inner.appendRunEvent(e).pipe(
        Effect.tap(() =>
          Effect.flatMap(runOf(inner, e.runId), (run) =>
            Effect.sync(() => {
              if (run) hub.publish(run.tenant, "runs")
            })).pipe(Effect.ignore)
        )
      ),
    listApprovals: (t, s) => inner.listApprovals(t, s),
    listRunApprovals: (id) => inner.listRunApprovals(id),
    getApproval: (id) => inner.getApproval(id),
    insertApprovalIfAbsent: (a: Approval) =>
      after(inner.insertApprovalIfAbsent(a), (inserted) => {
        if (inserted) hub.publish(a.tenant, "approvals")
      }),
    decideApproval: (a: Approval) =>
      after(inner.decideApproval(a), (won) => {
        if (won) {
          hub.publish(a.tenant, "approvals")
          hub.publish(a.tenant, "runs")
        }
      }),
    askTurn: (r, l) =>
      after(inner.askTurn(r, l), (answer) => {
        if (answer !== "refused") hub.publish(r.tenant, "runs")
      }),
    grantTurns: (t, max) =>
      after(inner.grantTurns(t, max), (granted) => {
        if (granted > 0) hub.publish(t, "runs")
      }),
    listWaitingTenants: () => inner.listWaitingTenants(),
    countRunsAtWork: (t) => inner.countRunsAtWork(t),
    countQueuedRuns: (t) => inner.countQueuedRuns(t),
    listUnendedRuns: (t, job) => inner.listUnendedRuns(t, job),
    countUnendedRuns: (t, requester) => inner.countUnendedRuns(t, requester),
    listUndelivered: () => inner.listUndelivered(),
    markDelivered: (id) => inner.markDelivered(id),
    listAgents: (t) => inner.listAgents(t),
    upsertAgent: (a: Agent) => after(inner.upsertAgent(a), () => hub.publish(a.tenant, "agents")),
    announceAgent: (a, served) =>
      after(inner.announceAgent(a, served), (standing) => {
        if (standing === "changed") hub.publish(a.tenant, "agents")
      }),
    listAdmissions: (t) => inner.listAdmissions(t),
    putAdmission: (a: JobAdmission) => after(inner.putAdmission(a), () => hub.publish(a.tenant, "jobs")),
    deleteAdmission: (t, id) => after(inner.deleteAdmission(t, id), () => hub.publish(t, "jobs")),
    listBindings: (t) => inner.listBindings(t),
    putBinding: (b) => after(inner.putBinding(b), () => hub.publish(b.tenant, "config")),
    deleteBinding: (b) => after(inner.deleteBinding(b), () => hub.publish(b.tenant, "config")),
    getMove: (t) => inner.getMove(t),
    listMoves: () => inner.listMoves(),
    // Under "settings", which every page of the console reads its frame from.
    setMove: (from, m) =>
      after(inner.setMove(from, m), (won) => {
        if (won) hub.publish(m.tenant, "settings")
      }),
    endMove: (t, from) =>
      after(inner.endMove(t, from), (won) => {
        if (won) hub.publish(t, "settings")
      }),
    listGrants: () => inner.listGrants(),
    putGrant: (g) => after(inner.putGrant(g), () => hub.publish(g.tenant, "plugins")),
    deleteGrant: (g) => after(inner.deleteGrant(g), () => hub.publish(g.tenant, "plugins")),
    listToolHosts: () => inner.listToolHosts(),
    putToolHost: (h) =>
      after(inner.putToolHost(h), (changed) => {
        if (changed) hub.publish(h.tenant, "plugins")
      }),
    listIntegrations: (t) => inner.listIntegrations(t),
    insertIntegration: (i) =>
      after(inner.insertIntegration(i), (inserted) => {
        if (inserted) hub.publish(i.tenant, "integrations")
      }),
    updateIntegration: (i) =>
      after(inner.updateIntegration(i), (updated) => {
        if (updated) hub.publish(i.tenant, "integrations")
      }),
    deleteIntegration: (t, id) => after(inner.deleteIntegration(t, id), () => hub.publish(t, "integrations")),
    listSkillDefinitions: (t) => inner.listSkillDefinitions(t),
    // Under "agents": it changes what an agent is told, and which of its jobs are still admitted.
    insertSkillDefinition: (d) =>
      after(inner.insertSkillDefinition(d), (inserted) => {
        if (inserted) hub.publish(d.tenant, "agents")
      }),
    updateSkillDefinition: (d) =>
      after(inner.updateSkillDefinition(d), (won) => {
        if (won) hub.publish(d.tenant, "agents")
      }),
    deleteSkillDefinition: (t, id) => after(inner.deleteSkillDefinition(t, id), () => hub.publish(t, "agents")),
    listPeerDefinitions: (t) => inner.listPeerDefinitions(t),
    insertPeerDefinition: (d) =>
      after(inner.insertPeerDefinition(d), (inserted) => {
        if (inserted) hub.publish(d.tenant, "agents")
      }),
    updatePeerDefinition: (d) =>
      after(inner.updatePeerDefinition(d), (won) => {
        if (won) hub.publish(d.tenant, "agents")
      }),
    deletePeerDefinition: (t, id) => after(inner.deletePeerDefinition(t, id), () => hub.publish(t, "agents")),
    listAgentDefinitions: (t) => inner.listAgentDefinitions(t),
    insertAgentDefinition: (d) =>
      after(inner.insertAgentDefinition(d), (inserted) => {
        if (inserted) hub.publish(d.tenant, "agents")
      }),
    updateAgentDefinition: (d) =>
      after(inner.updateAgentDefinition(d), (won) => {
        if (won) hub.publish(d.tenant, "agents")
      }),
    deleteAgentDefinition: (t, id) => after(inner.deleteAgentDefinition(t, id), () => hub.publish(t, "agents")),
    deleteAgent: (t, id) => after(inner.deleteAgent(t, id), () => hub.publish(t, "agents")),
    // a test belongs to its agent; a test's start is under "jobs", its progress is its run's
    saveAgentTest: (r) => after(inner.saveAgentTest(r), () => hub.publish(r.tenant, "agents")),
    deleteAgentTest: (t, a, id) =>
      after(inner.deleteAgentTest(t, a, id), (removed) => {
        if (removed) hub.publish(t, "agents")
      }),
    listJobDefinitions: (t) => inner.listJobDefinitions(t),
    listAllJobDefinitions: () => inner.listAllJobDefinitions(),
    getJobDefinition: (id) => inner.getJobDefinition(id),
    insertJobDefinition: (d) =>
      after(inner.insertJobDefinition(d), (inserted) => {
        if (inserted) hub.publish(d.tenant, "jobs")
      }),
    updateJobDefinition: (d) =>
      after(inner.updateJobDefinition(d), (won) => {
        if (won) hub.publish(d.tenant, "jobs")
      }),
    listPackInstalls: (t) => inner.listPackInstalls(t),
    // One write, and everything it may have added, changed or taken away.
    removePack: (i, e) =>
      after(inner.removePack(i, e), (removed) => {
        if (removed) { for (const topic of PACK_TOPICS) hub.publish(i.tenant, topic) }
      }),
    installPack: (w) =>
      after(inner.installPack(w), (installed) => {
        if (installed) { for (const topic of PACK_TOPICS) hub.publish(w.install.tenant, topic) }
      }),
    detachPack: (t, id, e) =>
      after(inner.detachPack(t, id, e), (detached) => {
        if (detached) hub.publish(t, "packs")
      }),
    listPackUploads: (t) => inner.listPackUploads(t),
    putPackUpload: (u, e) => after(inner.putPackUpload(u, e), () => hub.publish(u.tenant, "packs")),
    deletePackUpload: (t, id, e) =>
      after(inner.deletePackUpload(t, id, e), (removed) => {
        if (removed) hub.publish(t, "packs")
      }),
    insertTestRun: (t) => after(inner.insertTestRun(t), () => hub.publish(t.tenant, "jobs")),
    insertReleaseTest: (t) => after(inner.insertReleaseTest(t), () => hub.publish(t.tenant, "jobs")),
    deleteJobDefinition: (t, id) => after(inner.deleteJobDefinition(t, id), () => hub.publish(t, "jobs")),
    insertVersion: (v) => inner.insertVersion(v), // no event: the pointer written after it publishes one
    getVersion: (t, k, h) => inner.getVersion(t, k, h),
    listVersions: (t, k, n) => inner.listVersions(t, k, n),
    getSettings: (t) => inner.getSettings(t),
    putSettings: (s: TenantSettings) => after(inner.putSettings(s), () => hub.publish(s.tenant, "settings"))
  }
}
