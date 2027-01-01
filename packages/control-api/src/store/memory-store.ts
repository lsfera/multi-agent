import { canonicalHash } from "@agent-platform/arc-runtime"
import {
  type ApprovalId,
  DEFAULT_AMOUNT_CAP,
  type JobId,
  type PackInstall,
  type RunEvent,
  type RunId,
  type TenantId
} from "@agent-platform/contracts"
import { Clock, Effect } from "effect"
import { statusTime, taskState } from "../domain/a2a-task"
import { Unavailable } from "../domain/errors"
import {
  approvalDecided,
  type DomainEvent,
  eventsOfNewApproval,
  eventsOfReport,
  MAX_DELIVERY_ATTEMPTS,
  type StoredEvent,
  turnGranted,
  waitAfter
} from "../domain/events"
import { runId } from "../domain/ids"
import { GONE_MS, type ToolHost } from "../domain/installs"
import type { MoveState, TenantMove } from "../domain/moves"
import { announced, type OnRecord, type Served } from "../domain/registrations"
import { applyReport, isEnded } from "../domain/run"
import { isA2aRunOf, jobOfRun } from "../domain/run-ids"
import {
  type AllStatsQuery,
  type ApprovalFact,
  byTenant,
  type RunFact,
  statsOf,
  type StatsQuery
} from "../domain/stats"
import type { RunSums } from "../domain/sums"
import { isAtWork, nextTurns, type TurnLimits } from "../domain/turns"
import type {
  Agent,
  ApiIntegration,
  Approval,
  AuditEntry,
  Binding,
  DefinitionKind,
  Grant,
  JobAdmission,
  Run,
  TenantSettings
} from "../domain/types"
import { intact } from "../domain/versions"
import { KeyedLocks } from "./locks"
import type {
  A2aTasksQuery,
  AgentDefinition,
  AgentTestRef,
  DefinitionVersion,
  JobDefinition,
  LedgerClaim,
  LedgerWrite,
  PackUpload,
  PackWrite,
  PeerDefinition,
  ReleaseTest,
  RunsPage,
  SkillDefinition,
  Store,
  StoredVersion,
  TenantAuditEntry,
  TestRun,
  VersionMeta
} from "./store"
import { inputsOf, MAX_LISTED_INPUT } from "./store"
import { MAX_APPROVALS, newestFirst, soonestFirst } from "./store-rules"

const bindingKey = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
  JSON.stringify([b.tenant, b.level, b.scopeId, b.slot])

/** An audit entry about no run, as every store gives it back. */
const ofTenant = (e: TenantAuditEntry): AuditEntry => ({ runId: "-", ...e })

const hostKey = (h: Pick<ToolHost, "tenant" | "host">) => JSON.stringify([h.tenant, h.host])
const grantKey = (g: Pick<Grant, "tenant" | "serverId">) => JSON.stringify([g.tenant, g.serverId])

/** In-memory adapter for dev and tests. Fields are public so tests can seed and inspect. */
export class MemoryStore implements Store {
  runs = new Map<RunId, Run>()
  /** The runs that asked for their turn, with the limit of their job. */
  asked = new Map<RunId, number | undefined>()
  audit: AuditEntry[] = []
  events = new Map<string, RunEvent>()
  approvals = new Map<ApprovalId, Approval>()
  agents: Agent[] = []
  settings = new Map<string, TenantSettings>()
  admissions = new Map<string, JobAdmission>()
  bindings = new Map<string, Binding>()
  grants = new Map<string, Grant>()
  toolHosts = new Map<string, Omit<ToolHost, "unheardMs"> & { readonly heardAt: number }>()
  integrations = new Map<string, ApiIntegration>()
  agentDefinitions = new Map<string, AgentDefinition>()
  skillDefinitions = new Map<string, SkillDefinition>()
  peerDefinitions = new Map<string, PeerDefinition>()
  jobDefinitions = new Map<string, JobDefinition>()
  versions = new Map<string, DefinitionVersion>()
  /** The outbox: kept with the write, by id (the same fact twice is one). */
  outbox = new Map<
    string,
    {
      seq: number
      at: string
      event: DomainEvent
      attempts: number
      delivered: boolean
      takenBy: Set<string>
      lastAttemptMs?: number
    }
  >()

  private readonly locks = new KeyedLocks()
  withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Unavailable, R> =>
    this.locks.with(key, effect)
  ping = () => Effect.void
  withLockIfFree = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>) => this.locks.tryWith(key, effect)

  constructor(private readonly clock: () => string = () => new Date().toISOString()) {}

  private lastSeq = 0
  private keep(events: ReadonlyArray<DomainEvent>) {
    for (const event of events) {
      if (!this.outbox.has(event.id)) {
        this.outbox.set(event.id, {
          seq: ++this.lastSeq,
          at: this.clock(),
          event,
          attempts: 0,
          delivered: false,
          takenBy: new Set()
        })
      }
    }
  }
  pendingEvents = (limit: number) =>
    Effect.sync((): ReadonlyArray<StoredEvent> => {
      const now = Date.parse(this.clock())
      const due = (e: { attempts: number; lastAttemptMs?: number }) =>
        e.lastAttemptMs === undefined || e.lastAttemptMs + waitAfter(e.attempts) <= now
      // A run's later events stay behind one of its events that is waiting for its back-off, or is parked.
      const held = new Set<string>()
      const out: StoredEvent[] = []
      for (const e of [...this.outbox.values()].filter((x) => !x.delivered).sort((a, b) => a.seq - b.seq)) {
        const subject = `${e.event.tenant}/${e.event.runId}`
        if (held.has(subject)) continue
        const parked = e.attempts >= MAX_DELIVERY_ATTEMPTS
        if (parked || !due(e)) held.add(subject)
        if (due(e)) out.push({ seq: e.seq, at: e.at, event: e.event, takenBy: [...e.takenBy], parked })
      }
      return [...out.filter((e) => !e.parked), ...out.filter((e) => e.parked)].slice(0, limit)
    })
  eventTaken = (id: string, handler: string) => Effect.sync(() => void this.outbox.get(id)?.takenBy.add(handler))
  countParkedEvents = () =>
    Effect.sync(() =>
      [...this.outbox.values()].filter((e) => !e.delivered && e.attempts >= MAX_DELIVERY_ATTEMPTS).length
    )
  pruneEvents = (before: string) =>
    Effect.sync(() => {
      let n = 0
      for (const [id, e] of this.outbox) {
        if (e.delivered && e.at < before) {
          this.outbox.delete(id)
          n += 1
        }
      }
      return n
    })
  eventDelivered = (id: string) =>
    Effect.sync(() => {
      const e = this.outbox.get(id)
      if (e) e.delivered = true
    })
  eventFailed = (id: string) =>
    Effect.sync(() => {
      const e = this.outbox.get(id)
      if (e) {
        e.attempts += 1
        e.lastAttemptMs = Date.parse(this.clock())
      }
      return e?.attempts ?? 0
    })

  // Copied both ways, as a database would, so a caller cannot change what is kept.
  insertVersion = (v: DefinitionVersion) =>
    Effect.sync(() => {
      const key = JSON.stringify([v.tenant, v.kind, v.hash])
      if (this.versions.has(key)) return false
      this.versions.set(key, JSON.parse(JSON.stringify(v)))
      return true
    })
  // As in Postgres: the content comes back as stored and only if it still matches its hash; lists carry no content.
  getVersion = (tenant: TenantId, kind: DefinitionKind, hash: string) =>
    Effect.suspend((): Effect.Effect<StoredVersion | undefined, Unavailable> => {
      const found = this.versions.get(JSON.stringify([tenant, kind, hash]))
      if (!found) return Effect.succeed(undefined)
      const version: StoredVersion = structuredClone(found)
      return intact(version)
        ? Effect.succeed(version)
        : Effect.fail(new Unavailable({ cause: `stored ${kind} ${hash} does not match its hash`, lasting: true }))
    })
  listVersions = (tenant: TenantId, kind: DefinitionKind, name: string) =>
    Effect.sync(() =>
      [...this.versions.values()].filter((v) => v.tenant === tenant && v.kind === kind && v.name === name)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.hash.localeCompare(b.hash))
        .map(({ tenant, kind, hash, name, createdBy, createdAt }): VersionMeta => ({
          tenant,
          kind,
          hash,
          name,
          createdBy,
          createdAt
        }))
    )

  listSkillDefinitions = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.skillDefinitions.values()].filter((d) => d.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertSkillDefinition = (d: SkillDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (this.skillDefinitions.has(key)) return false
      this.skillDefinitions.set(key, d)
      return true
    })
  updateSkillDefinition = (d: SkillDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (!this.skillDefinitions.has(key)) return false
      this.skillDefinitions.set(key, d)
      return true
    })
  deleteSkillDefinition = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.skillDefinitions.delete(JSON.stringify([tenant, id]))
    })
  listPeerDefinitions = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.peerDefinitions.values()].filter((d) => d.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertPeerDefinition = (d: PeerDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (this.peerDefinitions.has(key)) return false
      this.peerDefinitions.set(key, d)
      return true
    })
  updatePeerDefinition = (d: PeerDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (!this.peerDefinitions.has(key)) return false
      this.peerDefinitions.set(key, d)
      return true
    })
  deletePeerDefinition = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.peerDefinitions.delete(JSON.stringify([tenant, id]))
    })
  listAgentDefinitions = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.agentDefinitions.values()].filter((d) => d.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertAgentDefinition = (d: AgentDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (this.agentDefinitions.has(key)) return false
      this.agentDefinitions.set(key, d)
      return true
    })
  updateAgentDefinition = (d: AgentDefinition) =>
    Effect.sync(() => {
      const key = JSON.stringify([d.tenant, d.id])
      if (!this.agentDefinitions.has(key)) return false
      this.agentDefinitions.set(key, d)
      return true
    })
  deleteAgentDefinition = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.agentDefinitions.delete(JSON.stringify([tenant, id]))
    })
  deleteAgent = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.agents = this.agents.filter((a) => !(a.id === id && a.tenant === tenant))
    })
  listAllJobDefinitions = () =>
    Effect.sync(() => [...this.jobDefinitions.values()].sort((a, b) => a.id.localeCompare(b.id)))
  listJobDefinitions = (tenant: TenantId) =>
    Effect.map(this.listAllJobDefinitions(), (all) => all.filter((d) => d.tenant === tenant))
  getJobDefinition = (id: string) => Effect.sync(() => [...this.jobDefinitions.values()].find((d) => d.id === id))
  insertJobDefinition = (d: JobDefinition) =>
    Effect.sync(() => {
      if (this.jobDefinitions.has(d.id)) return false
      this.jobDefinitions.set(d.id, d)
      return true
    })
  updateJobDefinition = (d: JobDefinition) =>
    Effect.sync(() => {
      if (this.jobDefinitions.get(d.id)?.tenant !== d.tenant) return false
      this.jobDefinitions.set(d.id, d)
      return true
    })
  deleteJobDefinition = (tenant: TenantId, id: JobId) => Effect.sync(() => this.withoutJob(tenant, id))
  private withoutJob = (tenant: TenantId, id: string) => {
    if (this.jobDefinitions.get(id)?.tenant === tenant) this.jobDefinitions.delete(id)
    for (const [k, b] of this.bindings) {
      if (b.tenant === tenant && b.level === "job" && b.scopeId === id) this.bindings.delete(k)
    }
  }
  releaseTests: ReleaseTest[] = []
  insertReleaseTest = (t: ReleaseTest) =>
    Effect.sync(() => {
      this.releaseTests.push(t)
    })
  listReleaseTests = (tenant: TenantId, jobId: JobId) =>
    Effect.sync(() =>
      this.releaseTests.filter((t) => t.tenant === tenant && t.jobId === jobId).sort((a, b) => b.at.localeCompare(a.at))
    )
  agentTests = new Map<string, AgentTestRef>()
  saveAgentTest = (t: AgentTestRef) =>
    Effect.sync(() => {
      this.agentTests.set(JSON.stringify([t.tenant, t.agentId, t.id]), t)
    })
  listAgentTests = (tenant: TenantId, agentId: string) =>
    Effect.sync(() =>
      [...this.agentTests.values()].filter((t) => t.tenant === tenant && t.agentId === agentId).sort((a, b) =>
        a.id.localeCompare(b.id)
      )
    )
  deleteAgentTest = (tenant: TenantId, agentId: string, id: string) =>
    Effect.sync(() => this.agentTests.delete(JSON.stringify([tenant, agentId, id])))
  testRuns: TestRun[] = []
  insertTestRun = (t: TestRun) =>
    Effect.sync(() => {
      this.testRuns.push(t)
    })
  listTestRuns = (tenant: TenantId, agentId: string) =>
    Effect.sync(() =>
      this.testRuns.filter((t) => t.tenant === tenant && t.agentId === agentId).sort((a, b) => b.at.localeCompare(a.at))
    )

  listIntegrations = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.integrations.values()].filter((i) => i.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  insertIntegration = (i: ApiIntegration) =>
    Effect.sync(() => {
      const key = JSON.stringify([i.tenant, i.id])
      if (this.integrations.has(key)) return false
      this.integrations.set(key, i)
      return true
    })
  updateIntegration = (i: ApiIntegration) =>
    Effect.sync(() => {
      const key = JSON.stringify([i.tenant, i.id])
      if (!this.integrations.has(key)) return false
      this.integrations.set(key, i)
      return true
    })
  deleteIntegration = (tenant: TenantId, id: string) =>
    Effect.sync(() => {
      this.integrations.delete(JSON.stringify([tenant, id]))
    })

  packInstalls = new Map<string, PackInstall>()
  listPackInstalls = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.packInstalls.values()].filter((p) => p.tenant === tenant).sort((a, b) =>
        a.packId.localeCompare(b.packId)
      )
    )
  /** Is this still the record of the pack? */
  private hasInstall = (i: PackInstall) =>
    canonicalHash(this.packInstalls.get(JSON.stringify([i.tenant, i.packId])) ?? null) === canonicalHash(i)
  /** Takes a pack's part away, with what belongs to it alone. */
  private withoutPart = (tenant: TenantId, { id, kind }: PackInstall["parts"][number]) => {
    const key = JSON.stringify([tenant, id])
    if (kind === "integration") this.integrations.delete(key)
    else if (kind === "skill") this.skillDefinitions.delete(key)
    else if (kind === "agent") {
      this.agentDefinitions.delete(key)
      this.agents = this.agents.filter((a) => !(a.id === id && a.tenant === tenant))
      for (const [k, t] of this.agentTests) if (t.tenant === tenant && t.agentId === id) this.agentTests.delete(k)
    } else {
      this.withoutJob(tenant, id)
      this.admissions.delete(`${tenant}/${id}`)
    }
  }
  installPack = (w: PackWrite) =>
    Effect.sync(() => {
      const key = (x: { tenant: TenantId; id: string }) => JSON.stringify([x.tenant, x.id])
      const pack = JSON.stringify([w.install.tenant, w.install.packId])
      const changed = w.upgrade?.changed
      if (
        (w.upgrade ? !this.hasInstall(w.upgrade.from) : this.packInstalls.has(pack)) ||
        changed?.integrations.some((i) => !this.integrations.has(key(i))) ||
        changed?.skills.some((d) => !this.skillDefinitions.has(key(d))) ||
        changed?.agents.some((d) => !this.agentDefinitions.has(key(d))) ||
        changed?.jobs.some((d) => this.jobDefinitions.get(d.id)?.tenant !== d.tenant) ||
        w.integrations.some((i) => this.integrations.has(key(i))) ||
        w.skills.some((d) => this.skillDefinitions.has(key(d))) ||
        w.agents.some((d) => this.agentDefinitions.has(key(d))) || w.jobs.some((d) => this.jobDefinitions.has(d.id))
      ) return false
      for (const p of w.upgrade?.removed ?? []) this.withoutPart(w.install.tenant, p)
      for (const i of [...w.integrations, ...changed?.integrations ?? []]) this.integrations.set(key(i), i)
      for (const d of [...w.skills, ...changed?.skills ?? []]) this.skillDefinitions.set(key(d), d)
      for (const d of [...w.agents, ...changed?.agents ?? []]) this.agentDefinitions.set(key(d), d)
      for (const d of changed?.jobs ?? []) this.jobDefinitions.set(d.id, d)
      for (const d of w.jobs) {
        this.jobDefinitions.set(d.id, d)
        this.admissions.delete(`${d.tenant}/${d.id}`)
      }
      this.packInstalls.set(pack, w.install)
      this.audit.push(ofTenant(w.audit))
      return true
    })
  removePack = (install: PackInstall, audit: TenantAuditEntry) =>
    Effect.sync(() => {
      if (!this.hasInstall(install)) return false
      this.packInstalls.delete(JSON.stringify([install.tenant, install.packId]))
      for (const p of install.parts) this.withoutPart(install.tenant, p)
      this.audit.push(ofTenant(audit))
      return true
    })
  detachPack = (tenant: TenantId, packId: string, audit: TenantAuditEntry) =>
    Effect.sync(() => {
      if (!this.packInstalls.delete(JSON.stringify([tenant, packId]))) return false
      this.audit.push(ofTenant(audit))
      return true
    })
  packUploads = new Map<string, PackUpload>()
  listPackUploads = (tenant: TenantId) =>
    Effect.sync(() =>
      [...this.packUploads.values()].filter((u) => u.tenant === tenant).sort((a, b) => a.id.localeCompare(b.id))
    )
  putPackUpload = (u: PackUpload, audit: TenantAuditEntry) =>
    Effect.sync(() => {
      this.packUploads.set(JSON.stringify([u.tenant, u.id]), u)
      this.audit.push(ofTenant(audit))
    })
  deletePackUpload = (tenant: TenantId, id: string, audit: TenantAuditEntry) =>
    Effect.sync(() => {
      if (!this.packUploads.delete(JSON.stringify([tenant, id]))) return false
      this.audit.push(ofTenant(audit))
      return true
    })

  moves = new Map<TenantId, TenantMove>()
  getMove = (tenant: TenantId) => Effect.sync(() => this.moves.get(tenant))
  listMoves = () => Effect.sync(() => [...this.moves.values()].sort((a, b) => a.tenant < b.tenant ? -1 : 1))
  setMove = (from: MoveState | undefined, move: TenantMove) =>
    Effect.sync(() => {
      if (this.moves.get(move.tenant)?.state !== from) return false
      this.moves.set(move.tenant, move)
      return true
    })
  endMove = (tenant: TenantId, from: MoveState) =>
    Effect.sync(() => this.moves.get(tenant)?.state === from && this.moves.delete(tenant))

  listGrants = () => Effect.sync(() => [...this.grants.values()])
  putGrant = (g: Grant) =>
    Effect.sync(() => {
      this.grants.set(grantKey(g), g)
    })
  deleteGrant = (g: Pick<Grant, "tenant" | "serverId" | "revision">) =>
    Effect.sync(() => {
      if (this.grants.get(grantKey(g))?.revision === g.revision) this.grants.delete(grantKey(g))
    })
  listToolHosts = () =>
    Effect.map(Clock.currentTimeMillis, (now) =>
      [...this.toolHosts.values()]
        .map(({ heardAt, ...h }) => ({ ...h, unheardMs: now - heardAt }))
        .sort((a, b) => a.tenant < b.tenant || (a.tenant === b.tenant && a.host < b.host) ? -1 : 1))
  putToolHost = (h: Omit<ToolHost, "unheardMs">) =>
    Effect.map(Clock.currentTimeMillis, (heardAt) => {
      const key = hostKey(h)
      const gone = [...this.toolHosts].filter(([k, o]) =>
        k !== key && o.tenant === h.tenant && heardAt - o.heardAt > GONE_MS
      )
      for (const [k] of gone) this.toolHosts.delete(k)
      const before = this.toolHosts.get(key)?.servers ?? {}
      if (Object.keys(h.servers).length === 0) this.toolHosts.delete(key)
      else this.toolHosts.set(key, { ...h, heardAt })
      return gone.length > 0 || canonicalHash(before) !== canonicalHash(h.servers)
    })

  listBindings = (tenant: TenantId) => Effect.sync(() => [...this.bindings.values()].filter((b) => b.tenant === tenant))
  putBinding = (b: Binding) =>
    Effect.sync(() => {
      this.bindings.set(bindingKey(b), b)
    })
  deleteBinding = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
    Effect.sync(() => {
      this.bindings.delete(bindingKey(b))
    })

  listRuns = (tenant: TenantId, page: RunsPage) =>
    Effect.sync(() =>
      [...this.runs.values()].filter((r) => r.tenant === tenant)
        .sort(newestFirst)
        .filter((r) => page.before === undefined || newestFirst(r, page.before) > 0)
        .slice(0, page.limit)
    )
  getRun = (id: RunId) => Effect.sync(() => this.runs.get(id))
  listA2aTasks = (q: A2aTasksQuery) =>
    Effect.sync(() => {
      const since = q.since === undefined ? undefined : Date.parse(q.since)
      const newest = (t: { run: Run; at: string }) => ({ startedAt: t.at, id: t.run.id })
      const matching = [...this.runs.values()]
        .filter((r) =>
          r.tenant === q.tenant && r.requester === q.requester && isA2aRunOf(q.job, r.id) &&
          (q.runId === undefined || r.id === q.runId) && (q.state === undefined || taskState(r) === q.state)
        )
        .map((run) => ({ run, at: statusTime(run.startedAt, this.ended.get(run.id)) }))
        .filter((t) => since === undefined || Date.parse(t.at) >= since)
        // The order of `newestFirst`, by the status time.
        .sort((a, b) => newestFirst(newest(a), newest(b)))
      const after = q.after && { startedAt: q.after.at, id: q.after.id }
      return {
        tasks: matching.filter((t) => after === undefined || newestFirst(newest(t), after) > 0).slice(0, q.limit),
        total: matching.length
      }
    })
  listUnendedRuns = (tenant?: TenantId, job?: JobId) =>
    Effect.sync(() =>
      [...this.runs.values()].filter((r) =>
        !isEnded(r.status) && (tenant === undefined || r.tenant === tenant) &&
        (job === undefined || jobOfRun(r.id) === job)
      )
    )
  /** Moves the waiting runs that may start to `running`, and says which. */
  private grant(tenant: TenantId, max: number | undefined): ReadonlyArray<RunId> {
    const own = [...this.runs.values()].filter((r) => r.tenant === tenant)
    const atWork = new Map<string, number>()
    for (const r of own.filter((r) => isAtWork(r, own.filter((m) => m.parent === r.id)))) {
      const job = jobOfRun(r.id) ?? ""
      atWork.set(job, (atWork.get(job) ?? 0) + 1)
    }
    const waiting = own.filter((r) => r.status === "queued" && this.asked.has(r.id)).sort((a, b) => newestFirst(b, a))
      .map((r) => ({ id: r.id, job: jobOfRun(r.id), jobMax: this.asked.get(r.id) }))
    const next = nextTurns(atWork, waiting, max)
    for (const id of next) this.runs.set(id, { ...this.runs.get(id)!, status: "running" })
    return next
  }
  askTurn = (run: Run, limits: TurnLimits) =>
    Effect.sync(() => {
      const known = this.runs.get(run.id)
      if (known && known.tenant !== run.tenant) return "refused" as const
      if (known && isEnded(known.status)) return "granted" as const
      const next = applyReport(known, { ...run, status: known && known.status !== "queued" ? "running" : "queued" })!
      this.putRun(next)
      this.keep(eventsOfReport(known, next))
      if (next.status === "running") return "granted" as const
      this.asked.set(run.id, limits.job)
      const granted = this.grant(run.tenant, limits.tenant)
      this.keep(granted.filter((id) => id !== run.id).map((id) => turnGranted(run.tenant, id)))
      return granted.includes(run.id) ? "granted" as const : "waits" as const
    })
  grantTurns = (tenant: TenantId, max: number | undefined) =>
    Effect.sync(() => {
      const granted = this.grant(tenant, max)
      this.keep(granted.map((id) => turnGranted(tenant, id)))
      return granted.length
    })
  listWaitingTenants = () =>
    Effect.sync(() => [
      ...new Set(
        [...this.runs.values()].filter((r) => r.status === "queued" && this.asked.has(r.id)).map((r) => r.tenant)
      )
    ])
  countRunsAtWork = (tenant?: TenantId) =>
    Effect.sync(() => {
      const counts = new Map<TenantId, number>()
      for (const r of this.runs.values()) {
        const atWork = r.status === "running" || (r.status === "queued" && !this.asked.has(r.id))
        if (atWork && (tenant === undefined || r.tenant === tenant)) {
          counts.set(r.tenant, (counts.get(r.tenant) ?? 0) + 1)
        }
      }
      return counts
    })
  countQueuedRuns = (tenant: TenantId) =>
    Effect.sync(() => [...this.runs.values()].filter((r) => r.tenant === tenant && r.status === "queued").length)
  countUnendedRuns = (tenant: TenantId, requester: string) =>
    Effect.sync(() =>
      [...this.runs.values()].filter((r) =>
        !isEnded(r.status) && r.tenant === tenant && r.requester === requester && r.parent === undefined
      ).length
    )
  insertRunIfAbsent = (run: Run) =>
    Effect.sync(() => {
      if (this.runs.has(run.id)) return false
      this.putRun(run)
      this.keep(eventsOfReport(undefined, run))
      return true
    })
  upsertRun = (run: Run) =>
    Effect.sync(() => {
      const known = this.runs.get(run.id)
      const next = applyReport(known, run)
      if (next === undefined) return false
      this.putRun(next)
      this.keep(eventsOfReport(known, next))
      return true
    })
  /** When each run ended, and what is counted of it (`countRun`). */
  ended = new Map<RunId, string>()
  counted = new Map<RunId, RunSums["usage"]>()
  private putRun(run: Run) {
    this.runs.set(run.id, run)
    if (isEnded(run.status) && !this.ended.has(run.id)) this.ended.set(run.id, this.clock())
  }
  listUncounted = (limit: number) =>
    Effect.sync(() => {
      const before = Date.parse(this.clock()) - 30_000
      return [...this.runs.values()]
        .filter((r) => isEnded(r.status) && !this.counted.has(r.id) && !this.moves.has(r.tenant))
        .filter((r) => Date.parse(this.ended.get(r.id) ?? r.startedAt) < before)
        .sort(newestFirst).slice(0, limit).map((r) => r.id)
    })
  countRun = (id: RunId, sums: RunSums) =>
    Effect.sync(() => {
      const run = this.runs.get(id)
      if (run === undefined || !isEnded(run.status) || this.counted.has(id) || this.moves.has(run.tenant)) return
      this.counted.set(id, sums.usage)
      if (!this.ended.has(id) && sums.lastAt !== undefined) this.ended.set(id, sums.lastAt)
      for (const { approvalId, at } of sums.asked) {
        const a = [...this.approvals.values()].find((x) => x.id === approvalId && x.runId === id)
        if (a !== undefined && a.askedAt === undefined) this.approvals.set(a.id, { ...a, askedAt: at })
      }
    })
  readStats = (q: StatsQuery) => this.count(q, (r) => r.tenant === q.tenant)
  readAllStats = (q: AllStatsQuery) =>
    Effect.map(this.count(q, () => true, (r) => ({ job: r.tenant, agent: "" })), byTenant)
  private count = (
    q: Omit<StatsQuery, "tenant">,
    counts: (r: Run) => boolean,
    names = (r: Run) => ({ job: jobOfRun(r.id) ?? "", agent: r.agentId })
  ) =>
    Effect.sync(() => {
      const since = (from: string | undefined, to: string | undefined) =>
        from === undefined || to === undefined ? {} : { seconds: Math.max(0, Date.parse(to) - Date.parse(from)) / 1000 }
      const runs = [...this.runs.values()].filter(counts)
      const facts = runs.map((r): RunFact => ({
        ...names(r),
        startedAt: r.startedAt,
        member: r.parent !== undefined,
        trial: r.trial === true,
        end: isEnded(r.status) ? r.outcome ?? r.status : "open",
        ...since(r.startedAt, this.ended.get(r.id)),
        usage: this.counted.get(r.id) ?? []
      }))
      const approvals = [...this.approvals.values()].flatMap((a): ApprovalFact[] => {
        const run = this.runs.get(a.runId)
        if (run === undefined || run.tenant !== a.tenant || !counts(run) || a.askedAt === undefined) return []
        const waiting = a.status === "pending"
        return [{
          ...names(run),
          askedAt: a.askedAt,
          trial: run.trial === true,
          state: a.status !== "pending" ? a.status : isEnded(run.status) ? "expired" : "waiting",
          ...(waiting ? {} : since(a.askedAt, a.decidedAt))
        }]
      })
      const now = Date.parse(this.clock())
      const late = runs.filter((r) =>
        isEnded(r.status) && !this.counted.has(r.id) &&
        Date.parse(this.ended.get(r.id) ?? r.startedAt) < now - 5 * 60_000 &&
        Date.parse(r.startedAt) >= Date.parse(q.bounds[0]!)
      ).sort(newestFirst)[0]
      return { ...statsOf(q, facts, approvals), ...(late === undefined ? {} : { completeFrom: late.startedAt }) }
    })
  listAudit = (runId: RunId) => Effect.sync(() => this.audit.filter((a) => a.runId === runId))
  appendAudit = (entry: AuditEntry) =>
    Effect.sync(() => {
      this.audit.push(entry)
    })
  appendTenantAudit = (_tenant: TenantId, entry: TenantAuditEntry) =>
    Effect.sync(() => {
      this.audit.push(ofTenant(entry))
    })
  appendAuditOnce = (entry: AuditEntry) =>
    Effect.sync(() => {
      const there = this.audit.some((a) =>
        a.runId === entry.runId && a.step === entry.step && a.ts === entry.ts && a.outcome === entry.outcome
      )
      if (!there) this.audit.push(entry)
      return !there
    })
  listRunEvents = (runId: RunId) => Effect.sync(() => [...this.events.values()].filter((e) => e.runId === runId))
  listRunInputs = (runIds: ReadonlyArray<RunId>) =>
    Effect.sync(() => {
      const events = [...this.events.values()]
      return inputsOf(
        runIds.flatMap((id) => events.find((e) => e.runId === id) ?? [])
          .filter((e) => JSON.stringify(e).length <= MAX_LISTED_INPUT)
      )
    })
  private readonly writes = new Map<string, { result?: Record<string, unknown> }>()
  claimWrite = (w: LedgerWrite) =>
    Effect.sync((): LedgerClaim => {
      const id = JSON.stringify([w.tenant, w.key])
      const found = this.writes.get(id)
      if (!found) {
        this.writes.set(id, {})
        return { state: "claimed" }
      }
      return found.result ? { state: "done", result: found.result } : { state: "pending" }
    })
  completeWrite = (tenant: string, key: string, result: Record<string, unknown>) =>
    Effect.sync(() => {
      const found = this.writes.get(JSON.stringify([tenant, key]))
      if (found && !found.result) found.result = result
    })
  appendRunEvent = (e: RunEvent) =>
    Effect.sync(() => {
      if (!this.events.has(e.id)) this.events.set(e.id, e)
    })
  listApprovals = (tenant: TenantId, status?: Approval["status"]) =>
    Effect.sync(() => {
      const all = [...this.approvals.values()].filter((a) => a.tenant === tenant && (!status || a.status === status))
      const ended = (a: Approval) => isEnded(this.runs.get(a.runId)?.status ?? "running")
      return [
        ...all.filter((a) => a.status === "pending" && !ended(a)).sort(soonestFirst),
        ...all.filter((a) => a.status !== "pending").sort((a, b) =>
          (b.decidedAt ?? "").localeCompare(a.decidedAt ?? "") || soonestFirst(a, b)
        )
      ].slice(0, MAX_APPROVALS)
    })
  private readonly told = new Set<ApprovalId>()
  listUntoldApprovals = (tenant: TenantId) =>
    Effect.map(this.listApprovals(tenant, "pending"), (waiting) => waiting.filter((a) => !this.told.has(a.id)))
  approvalsTold = (ids: ReadonlyArray<ApprovalId>) => Effect.sync(() => ids.forEach((id) => this.told.add(id)))
  countUntoldApprovals = (tenants: ReadonlyArray<TenantId>, ms: number) =>
    Effect.map(
      Effect.forEach(tenants, (tenant) =>
        Effect.map(this.listUntoldApprovals(tenant), (waiting) => {
          const late = Date.parse(this.clock()) - ms
          const asked = waiting.flatMap(({ askedAt }) =>
            askedAt !== undefined && Date.parse(askedAt) <= late ? [askedAt] : []
          ).sort()
          return asked[0] === undefined ? [] : [{ tenant, untold: asked.length, since: asked[0] }]
        })),
      (found) => found.flat()
    )
  listRunApprovals = (runId: RunId) => Effect.sync(() => [...this.approvals.values()].filter((a) => a.runId === runId))
  getApproval = (id: ApprovalId) => Effect.sync(() => this.approvals.get(id))
  insertApprovalIfAbsent = (a: Approval) => Effect.sync(() => {
    if (this.approvals.has(a.id)) return false
    this.approvals.set(a.id, { ...a, askedAt: this.clock() })
    this.keep(eventsOfNewApproval(a))
    return true
  })
  decideApproval = (decided: Approval) => Effect.sync(() => {
    const current = this.approvals.get(decided.id)
    if (!current || current.status !== "pending") return false
    this.approvals.set(decided.id, { ...decided, askedAt: current.askedAt })
    this.undelivered.add(decided.id)
    if (decided.status !== "pending") this.keep([approvalDecided({ ...decided, status: decided.status })])
    return true
  })
  private readonly undelivered = new Set<ApprovalId>()
  listUndelivered = () =>
    Effect.sync(() => [...this.undelivered].slice(0, 100).flatMap((id) => this.approvals.get(id) ?? []))
  markDelivered = (id: ApprovalId) => Effect.sync(() => void this.undelivered.delete(id))
  listAgents = (tenant: TenantId) => Effect.sync(() => this.agents.filter((a) => a.tenant === tenant))
  /** Of an agent that workers announced: since when, and since when another version is announced. */
  private readonly announcements = new Map<string, Omit<OnRecord, "agent">>()
  private putAgent(a: Agent, times: Omit<OnRecord, "agent"> = {}) {
    this.agents = [...this.agents.filter((x) => !(x.id === a.id && x.tenant === a.tenant)), a]
    this.announcements.set(`${a.tenant}/${a.id}`, times)
  }
  upsertAgent = (a: Agent) => Effect.sync(() => this.putAgent(a))
  announceAgent = (a: Agent, served: Served) =>
    Effect.sync(() => {
      const agent = this.agents.find((x) => x.id === a.id && x.tenant === a.tenant)
      const known = agent && { agent, ...this.announcements.get(`${a.tenant}/${a.id}`) }
      const { keep, standing } = announced(known, a, served, Date.now())
      if (keep) this.putAgent(keep.agent, { since: keep.since, by: keep.by, contestedAt: keep.contestedAt })
      return standing
    })
  listAdmissions = (tenant: TenantId) =>
    Effect.sync(() => [...this.admissions.values()].filter((a) => a.tenant === tenant))
  putAdmission = (a: JobAdmission) =>
    Effect.sync(() => {
      this.admissions.set(`${a.tenant}/${a.jobId}`, a)
    })
  deleteAdmission = (tenant: TenantId, jobId: JobId) =>
    Effect.sync(() => {
      this.admissions.delete(`${tenant}/${jobId}`)
    })
  getSettings = (tenant: TenantId) =>
    // Never configured: separation of duties on, and the default cap, on.
    Effect.sync(() =>
      this.settings.get(tenant) ??
        { tenant, separationOfDuties: true, amountCapped: true, amountCap: DEFAULT_AMOUNT_CAP }
    )
  putSettings = (s: TenantSettings) =>
    Effect.sync(() => {
      this.settings.set(s.tenant, s)
    })
}
