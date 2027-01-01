import { Effect, Option, Schema, Semaphore } from "effect"
import pg from "pg"
import { Unavailable } from "../domain/errors"
import {
  approvalDecided,
  type DomainEvent,
  DomainEventSchema,
  eventsOfNewApproval,
  eventsOfReport,
  MAX_DELIVERY_ATTEMPTS,
  PARKED_RETRY_MS,
  RETRY_STEP_MS,
  type StoredEvent,
  turnGranted
} from "../domain/events"
import { GONE_MS, type ToolHost } from "../domain/installs"
import type { MoveState, TenantMove } from "../domain/moves"
import { announced, type Served } from "../domain/registrations"
import { isEnded } from "../domain/run"
import { jobOfRun } from "../domain/run-ids"
import { type AllStatsQuery, byTenant, type StatsQuery, StatsSheet } from "../domain/stats"
import type { RunSums } from "../domain/sums"
import { nextTurns, type TurnLimits } from "../domain/turns"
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
import type {
  A2aTasksQuery,
  AgentDefinition,
  AgentTestRef,
  DefinitionVersion,
  JobDefinition,
  LedgerClaim,
  LedgerWrite,
  PackDefinitions,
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
import { MAX_APPROVALS } from "./store-rules"

import { PeerSchema } from "@agent-platform/arc-a2a/peers"
import { AgentSpecSchema, SkillSchema } from "@agent-platform/arc-llm"
import {
  AgentSchema,
  AmountCapSchema,
  ApiIntegrationSchema,
  type ApprovalId,
  ApprovalIdSchema,
  ApprovalStatusSchema,
  DEFAULT_AMOUNT_CAP,
  GrantSchema,
  HostServerSchema,
  JobGrantsSchema,
  type JobId,
  JobIdSchema,
  type PackInstall,
  PackInstallSchema,
  RunEventSchema,
  type RunId,
  RunIdSchema,
  RunStatusSchema,
  SummarySchema,
  type TenantId,
  TenantIdSchema
} from "@agent-platform/contracts"
import { JobSchema } from "../domain/jobs"
import { intact } from "../domain/versions"
import { KeyedLocks } from "./locks"
import { checkMigrated, migrate, migrations, type Queryable } from "./migrations"
export type { Queryable } from "./migrations"

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v))
/** Keeps events in the transaction of the write that made them; one already kept (same id) is the same fact. */
const keepEvents = async (query: Queryable["query"], events: ReadonlyArray<DomainEvent>) => {
  for (const e of events) {
    await query("INSERT INTO outbox (id, tenant, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (id) DO NOTHING", [
      e.id,
      e.tenant,
      JSON.stringify(e)
    ])
  }
}

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v))
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v)

const Ts = Schema.Union([Schema.instanceOf(Date), Schema.String])
const RunRow = Schema.Struct({
  id: RunIdSchema,
  tenant: TenantIdSchema,
  agent_id: Schema.String,
  status: RunStatusSchema,
  outcome: Schema.NullOr(Schema.String),
  started_at: Ts,
  requester: Schema.String,
  summary: SummarySchema,
  trial: Schema.Boolean,
  parent: Schema.NullOr(RunIdSchema)
})
const ApprovalRow = Schema.Struct({
  id: ApprovalIdSchema,
  run_id: RunIdSchema,
  tenant: TenantIdSchema,
  requester: Schema.String,
  amount: Schema.Number,
  status: ApprovalStatusSchema,
  tool: Schema.NullOr(Schema.String),
  tool_description: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(SummarySchema),
  asked_at: Schema.NullOr(Ts),
  wait_ms: Schema.NullOr(Schema.Number),
  decided_by: Schema.NullOr(Schema.String),
  decided_at: Schema.NullOr(Ts),
  reason: Schema.NullOr(Schema.String)
})
const VersionKind = Schema.Literals([
  "agent",
  "job",
  "integration",
  "release",
  "test",
  "data_source",
  "catalog_entry",
  "skill",
  "peer",
  "pack"
])
const VersionMetaRow = Schema.Struct({
  tenant: TenantIdSchema,
  kind: VersionKind,
  hash: Schema.String,
  name: Schema.String,
  created_by: Schema.String,
  created_at: Ts
})
// The content is read as stored: a version is history, and a schema written later must not decide whether an older
// one can be read. Its hash says whether it is still what was written.
const VersionRow = Schema.Struct({ ...VersionMetaRow.fields, content: Schema.Unknown })
const AuditRow = Schema.Struct({ run_id: Schema.String, ts: Ts, step: Schema.String, outcome: Schema.String })
const AdmissionRow = Schema.Struct({
  job_id: JobIdSchema,
  definition_hash: Schema.String,
  agent_spec_hash: Schema.NullOr(Schema.String),
  grants: JobGrantsSchema,
  waived_tools: Schema.Array(Schema.String),
  approved_by: Schema.String,
  approved_at: Ts,
  bindings_hash: Schema.NullOr(Schema.String),
  release: Schema.NullOr(Schema.String),
  integration_versions: Schema.NullOr(Schema.Record(Schema.String, Schema.String))
})
const BindingRow = Schema.Struct({
  level: Schema.Literals(["tenant", "team", "job"]),
  scope_id: Schema.String,
  slot: Schema.String,
  secret: Schema.String,
  allow_override: Schema.Boolean,
  set_by: Schema.String,
  set_at: Ts
})
const SettingsRow = Schema.Struct({
  separation_of_duties: Schema.Boolean,
  amount_capped: Schema.Boolean,
  amount_cap: AmountCapSchema
})
const SkillDefinitionDoc = Schema.Struct({
  tenant: TenantIdSchema,
  id: Schema.String,
  skill: SkillSchema,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String)
})
const PeerDefinitionDoc = Schema.Struct({
  tenant: TenantIdSchema,
  id: Schema.String,
  peer: PeerSchema,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String)
})
const AgentDefinitionDoc = Schema.Struct({
  tenant: TenantIdSchema,
  id: Schema.String,
  spec: AgentSpecSchema,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String)
})
const JobDefinitionDoc = Schema.Struct({
  tenant: TenantIdSchema,
  id: JobIdSchema,
  job: JobSchema,
  createdBy: Schema.String,
  createdAt: Schema.String,
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String)
})
const PackUploadDoc = Schema.Struct({
  tenant: TenantIdSchema,
  id: Schema.String,
  hash: Schema.String,
  uploadedBy: Schema.String,
  uploadedAt: Schema.String,
  summary: Schema.Unknown
})
const MoveDoc = Schema.Struct({
  tenant: TenantIdSchema,
  state: Schema.Literals(["paused", "arriving", "opening", "moved"]),
  since: Schema.String,
  to: Schema.optional(Schema.String),
  schedules: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  erasedAt: Schema.optional(Schema.String)
})
const ReleaseTestRow = Schema.Struct({
  run_id: RunIdSchema,
  tenant: TenantIdSchema,
  job_id: JobIdSchema,
  release: Schema.String,
  tested_by: Schema.String,
  tested_at: Ts
})

const AgentTestRow = Schema.Struct({
  tenant: TenantIdSchema,
  agent_id: Schema.String,
  id: Schema.String,
  version: Schema.String,
  created_by: Schema.String,
  created_at: Ts
})
const TestRunRow = Schema.Struct({
  run_id: RunIdSchema,
  tenant: TenantIdSchema,
  agent_id: Schema.String,
  test_id: Schema.String,
  test_version: Schema.String,
  agent_version: Schema.String,
  tested_by: Schema.String,
  tested_at: Ts
})

/**
 * A task's status time (`statusTime`, domain/a2a-task.ts). Cut to milliseconds, so that a cursor made of one says
 * exactly where its page ended; in UTC, as an index takes no expression that depends on the session's time zone.
 */
const STATUS_AT = "date_trunc('milliseconds', coalesce(ended_at, started_at) AT TIME ZONE 'UTC')"
/** The rule of domain/a2a-task.ts (`taskState`). */
const TASK_STATE = `CASE WHEN status = 'cancelled' OR outcome = 'cancelled' THEN 'canceled'
       WHEN outcome IN ('rejected', 'denied') THEN 'rejected' WHEN status = 'succeeded' THEN 'completed'
       WHEN status = 'failed' THEN 'failed' ELSE 'working' END`
const INSERT_RUN = `INSERT INTO runs
     (id, tenant, agent_id, status, outcome, started_at, requester, summary, trial, parent, job_id, ended_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,
       CASE WHEN $4::text IN ('succeeded', 'failed', 'cancelled') THEN now() END)`
// The rule of domain/run.ts (applyReport): a run id never moves between tenants, an ended run stays ended, one that has
// begun does not wait again, a trial is one from its start.
const UPSERT_RUN = `${INSERT_RUN}
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, outcome = EXCLUDED.outcome, summary = EXCLUDED.summary,
       started_at = EXCLUDED.started_at, job_id = EXCLUDED.job_id, ended_at = coalesce(runs.ended_at, EXCLUDED.ended_at)
     WHERE runs.tenant = EXCLUDED.tenant
       AND (runs.status NOT IN ('succeeded', 'failed', 'cancelled')
         OR (runs.status = EXCLUDED.status AND runs.outcome IS NOT DISTINCT FROM EXCLUDED.outcome))
       AND (EXCLUDED.status <> 'queued' OR runs.status = 'queued')
     RETURNING id`
const runValues = (r: Run) => [
  r.id,
  r.tenant,
  r.agentId,
  r.status,
  r.outcome ?? null,
  r.startedAt,
  r.requester,
  json(r.summary),
  r.trial === true,
  r.parent ?? null,
  jobOfRun(r.id) ?? null
]
/** Taken in the transaction that counts a tenant's runs at work and gives out places. */
const LOCK_AGENT = "SELECT pg_advisory_xact_lock(hashtextextended('agent|' || $1::text || '|' || $2::text, 0))"
/** Times as milliseconds, all on the database's clock. */
const READ_AGENT = `SELECT a.doc, extract(epoch FROM clock_timestamp())::float8 * 1000 AS now,
    extract(epoch FROM a.served_since)::float8 * 1000 AS since, a.served_by AS by,
    extract(epoch FROM a.contested_at)::float8 * 1000 AS contested
  FROM (VALUES (1)) one LEFT JOIN agents a ON a.tenant = $1 AND a.id = $2`
const PUT_AGENT = `INSERT INTO agents (tenant, id, doc, served_since, contested_at, served_by)
  VALUES ($1, $2, $3::jsonb, to_timestamp($4::float8 / 1000), to_timestamp($5::float8 / 1000), $6)
  ON CONFLICT (tenant, id) DO UPDATE SET doc = EXCLUDED.doc, served_since = EXCLUDED.served_since,
    contested_at = EXCLUDED.contested_at, served_by = EXCLUDED.served_by`
const LOCK_TURNS = "SELECT pg_advisory_xact_lock(hashtextextended('turns|' || $1::text, 0))"
const StandingRow = Schema.Struct({ status: RunStatusSchema, tenant: TenantIdSchema })
const WorkingRows = Schema.Array(Schema.Struct({ job_id: Schema.NullOr(Schema.String), n: Schema.Number }))
const WaitingRows = Schema.Array(
  Schema.Struct({
    id: RunIdSchema,
    job_id: Schema.NullOr(Schema.String),
    concurrent_runs: Schema.NullOr(Schema.Number)
  })
)
const runFrom = (r: typeof RunRow.Type): Run => ({
  id: r.id,
  tenant: r.tenant,
  agentId: r.agent_id,
  status: r.status,
  outcome: opt(r.outcome),
  startedAt: iso(r.started_at),
  requester: r.requester,
  summary: r.summary,
  ...(r.trial ? { trial: true } : {}),
  ...(r.parent ? { parent: r.parent } : {})
})
const approvalFrom = (r: typeof ApprovalRow.Type): Approval => ({
  id: r.id,
  runId: r.run_id,
  tenant: r.tenant,
  requester: r.requester,
  amount: r.amount,
  status: r.status,
  tool: opt(r.tool),
  toolDescription: opt(r.tool_description),
  summary: opt(r.summary),
  ...(r.asked_at === null ? {} : { askedAt: iso(r.asked_at) }),
  ...(r.wait_ms === null ? {} : { waitMs: r.wait_ms }),
  decidedBy: opt(r.decided_by),
  decidedAt: r.decided_at === null ? undefined : iso(r.decided_at),
  reason: opt(r.reason)
})
const versionMeta = (r: typeof VersionMetaRow.Type): VersionMeta => ({
  tenant: r.tenant,
  kind: r.kind,
  hash: r.hash,
  name: r.name,
  createdBy: r.created_by,
  createdAt: iso(r.created_at)
})

const APPROVAL_COLS =
  "id, run_id, tenant, requester, amount::float8 AS amount, status, tool, tool_description, summary, asked_at, wait_ms::float8 AS wait_ms, decided_by, decided_at, reason"
/** `soonestFirst` (store-rules.ts), as PostgreSQL says it. */
const SOONEST_FIRST = "asked_at + wait_ms * interval '1 millisecond' NULLS FIRST, asked_at NULLS FIRST, id"
/** An approval that a person can still decide and that the tenant's channel was not told of. */
const UNTOLD = `status = 'pending' AND told_at IS NULL AND NOT EXISTS (SELECT 1 FROM runs
  WHERE runs.id = approvals.run_id AND runs.status IN ('succeeded', 'failed', 'cancelled'))`

/**
 * How runs are grouped for a dashboard: `by` is what `grouping(slot, job, agent)` says of a row, 0 for each column that it
 * is grouped by.
 */
const BY_SLOT = 3
const BY_JOB = 5
const BY_AGENT = 6
const BY_NONE = 7
const grouped = { by: Schema.Number, slot: Schema.NullOr(Schema.Number), job: Schema.NullOr(Schema.String) }
const Percentiles = Schema.NullOr(Schema.Array(Schema.NullOr(Schema.Number)))
/**
 * Whose runs are counted: a tenant's (`$1`), or every tenant's, each with its tenant's name for its job's (`$1` is then
 * null, and a question that names no tenant by mistake finds nothing).
 */
const OF_TENANT = { is: "tenant = $1", job: "coalesce(job_id, '')", agent: "agent_id" }
const OF_ALL = { is: "$1::text IS NULL", job: "tenant", agent: "''::text" }
/** The runs of a query (domain/stats.ts): `$2` the bounds, `$3` a job, `$4` an agent, `$5` trials too. */
// `greatest` leaves a NULL out, so a run without an end would have taken no time at all.
const countedRuns = (
  of: typeof OF_TENANT
) => `SELECT id, width_bucket(started_at, $2::timestamptz[]) - 1 AS slot, ${of.job} AS job,
    ${of.agent} AS agent, parent IS NULL OR $4::text IS NOT NULL AS alone,
    CASE WHEN status IN ('succeeded', 'failed', 'cancelled') THEN coalesce(outcome, status) ELSE 'open' END AS "end",
    CASE WHEN ended_at IS NOT NULL THEN greatest(0, extract(epoch FROM ended_at - started_at)) END::float8 AS seconds
  FROM runs WHERE ${of.is} AND started_at >= ($2::timestamptz[])[1]
    AND started_at < ($2::timestamptz[])[cardinality($2::timestamptz[])]
    AND ($3::text IS NULL OR coalesce(job_id, '') = $3) AND ($4::text IS NULL OR agent_id = $4) AND ($5 OR NOT trial)`

const StoredRunEvent = Schema.fromJsonString(RunEventSchema)

/**
 * What Postgres says when it cannot now, and may in a moment (the class of its code): the connection, a state it is not in
 * (as a copy that no longer writes, after another took over), a transaction to make again, resources, an operator's doing.
 */
const PASSING = new Set(["08", "25", "40", "53", "57"])
/** Postgres refused a statement for what it says: asked again, it would refuse it again. */
const refused = (cause: unknown) => cause instanceof pg.DatabaseError && !PASSING.has(cause.code?.slice(0, 2) ?? "")
const failed = (cause: unknown) => new Unavailable({ cause, lasting: refused(cause) })
const unreadable = (cause: unknown) => new Unavailable({ cause, lasting: true })

/** A row this version cannot read is an error (Unavailable), not a value of the wrong shape. */
const decodeRows = <S extends Schema.Decoder<unknown>>(schema: S) => {
  const decode = Schema.decodeUnknownEffect(Schema.Array(schema))
  return (rows: readonly unknown[]): Effect.Effect<ReadonlyArray<S["Type"]>, Unavailable, S["DecodingServices"]> =>
    decode(rows).pipe(Effect.mapError(unreadable))
}
const runRows = decodeRows(RunRow)
const taskRows = decodeRows(Schema.Struct({ ...RunRow.fields, status_at: Ts }))
const idRows = decodeRows(Schema.Struct({ id: RunIdSchema }))
const endRows = decodeRows(Schema.Struct({
  ...grouped,
  agent: Schema.NullOr(Schema.String),
  end: Schema.String,
  n: Schema.Number
}))
const timeRows = decodeRows(Schema.Struct({ ...grouped, agent: Schema.NullOr(Schema.String), p: Percentiles }))
const tokenRows = decodeRows(Schema.Struct({
  ...grouped,
  agent: Schema.NullOr(Schema.String),
  provider: Schema.NullOr(Schema.String),
  model: Schema.NullOr(Schema.String),
  calls: Schema.Number,
  input: Schema.Number,
  output: Schema.Number
}))
const askedRows = decodeRows(Schema.Struct({
  slot: Schema.NullOr(Schema.Number),
  asked: Schema.Number,
  approved: Schema.Number,
  rejected: Schema.Number,
  expired: Schema.Number,
  seconds: Schema.NullOr(Schema.Number)
}))
const sinceRows = decodeRows(Schema.Struct({ at: Schema.NullOr(Ts) }))
const tenantRows = decodeRows(Schema.Struct({ tenant: TenantIdSchema }))
const countRows = decodeRows(Schema.Struct({ n: Schema.Number }))
const tenantCountRows = decodeRows(Schema.Struct({ tenant: TenantIdSchema, n: Schema.Number }))
const untoldRows = decodeRows(Schema.Struct({ tenant: TenantIdSchema, n: Schema.Number, since: Ts }))
const releaseTestRows = decodeRows(ReleaseTestRow)
const agentTestRows = decodeRows(AgentTestRow)
const testRunRows = decodeRows(TestRunRow)
const approvalRows = decodeRows(ApprovalRow)
const auditRows = decodeRows(AuditRow)
const admissionRows = decodeRows(AdmissionRow)
const bindingRows = decodeRows(BindingRow)
const settingsRows = decodeRows(SettingsRow)
const versionMetaRows = decodeRows(VersionMetaRow)
const versionRows = decodeRows(VersionRow)
/** The documents of a table that keeps each thing as one jsonb column. */
const docs = <T>(rows: ReadonlyArray<{ readonly doc: T }>) => rows.map((r) => r.doc)
const AnnouncedRow = Schema.Struct({
  doc: Schema.NullOr(AgentSchema),
  now: Schema.Number,
  since: Schema.NullOr(Schema.Number),
  by: Schema.NullOr(Schema.String),
  contested: Schema.NullOr(Schema.Number)
})
const agentDocs = (rows: readonly unknown[]) => Effect.map(decodeRows(Schema.Struct({ doc: AgentSchema }))(rows), docs)
const grantDocs = (rows: readonly unknown[]) => Effect.map(decodeRows(Schema.Struct({ doc: GrantSchema }))(rows), docs)
const toolHostRows = decodeRows(Schema.Struct({
  tenant: TenantIdSchema,
  host: Schema.String,
  unheardMs: Schema.Number,
  servers: Schema.Record(Schema.String, HostServerSchema)
}))
const integrationDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: ApiIntegrationSchema }))(rows), docs)
const skillDefinitionDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: SkillDefinitionDoc }))(rows), docs)
const peerDefinitionDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: PeerDefinitionDoc }))(rows), docs)
const agentDefinitionDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: AgentDefinitionDoc }))(rows), docs)
const jobDefinitionDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: JobDefinitionDoc }))(rows), docs)
const packInstallDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: PackInstallSchema }))(rows), docs)
const moveDocs = (rows: readonly unknown[]) => Effect.map(decodeRows(Schema.Struct({ doc: MoveDoc }))(rows), docs)
const packUploadDocs = (rows: readonly unknown[]) =>
  Effect.map(decodeRows(Schema.Struct({ doc: PackUploadDoc }))(rows), docs)

// How each definition is first saved: on its own, or with the rest of a pack in one transaction. Each gives back a row
// only when it wrote one, and replaces nothing.
type Statement = [text: string, params: unknown[]]
const newIntegration = (i: ApiIntegration): Statement => [
  "INSERT INTO api_integrations (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
  [i.tenant, i.id, json(i)]
]
const newSkill = (d: SkillDefinition): Statement => [
  "INSERT INTO skill_definitions (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
  [d.tenant, d.id, json(d)]
]
const newPeer = (d: PeerDefinition): Statement => [
  "INSERT INTO peer_definitions (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
  [d.tenant, d.id, json(d)]
]
const newAgent = (d: AgentDefinition): Statement => [
  "INSERT INTO agent_definitions (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
  [d.tenant, d.id, json(d)]
]
const newJob = (d: JobDefinition): Statement => [
  "INSERT INTO job_definitions (id, tenant, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id",
  [d.id, d.tenant, json(d)]
]
/** An entry of a run is its tenant's through the run; one about something else says whose it is. */
const newTenantAudit = (tenant: TenantId, e: TenantAuditEntry): Statement => [
  "INSERT INTO audit (run_id, ts, step, outcome, tenant) VALUES ('-',$1,$2,$3,$4)",
  [e.ts, e.step, e.outcome, tenant]
]
const noAdmission = (tenant: TenantId, jobId: JobId): Statement => [
  "DELETE FROM job_admissions WHERE tenant = $1 AND job_id = $2",
  [tenant, jobId]
]
/** The keys bound to this job alone. They go with it: nobody could see them, and a job made again under its id would use them. */
const noBindings = (tenant: TenantId, jobId: JobId): Statement => [
  "DELETE FROM bindings WHERE tenant = $1 AND level = 'job' AND scope_id = $2",
  [tenant, jobId]
]
const integrationAgain = (i: ApiIntegration): Statement => [
  "UPDATE api_integrations SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id",
  [i.tenant, i.id, json(i)]
]
/** The same definitions under other content. Each gives back a row only when there was one. */
const newContent = ({ agents, integrations, jobs, skills }: PackDefinitions): Statement[] => [
  ...integrations.map(integrationAgain),
  ...skills.map((d): Statement => [
    "UPDATE skill_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id",
    [d.tenant, d.id, json(d)]
  ]),
  ...agents.map((d): Statement => [
    "UPDATE agent_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id",
    [d.tenant, d.id, json(d)]
  ]),
  ...jobs.map((d): Statement => [
    "UPDATE job_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id",
    [d.tenant, d.id, json(d)]
  ])
]
/** Takes a pack's part away, with what belongs to it alone. */
const withoutPart = (tenant: TenantId, { id, kind }: PackInstall["parts"][number]): Statement[] => {
  const from = (table: string, column = "id"): Statement => [
    `DELETE FROM ${table} WHERE tenant = $1 AND ${column} = $2`,
    [tenant, id]
  ]
  switch (kind) {
    case "integration":
      return [from("api_integrations")]
    case "skill":
      return [from("skill_definitions")]
    case "agent":
      return [from("agent_definitions"), from("agents"), from("agent_tests", "agent_id")]
    case "job":
      return [from("job_definitions"), noAdmission(tenant, id as JobId), noBindings(tenant, id as JobId)]
  }
}
/** Thrown in a transaction to undo it when one of its writes finds its id taken, or what it was planned from changed. */
class Taken extends Error {}

export class PostgresStore implements Store {
  /**
   * `maxLocks` is how many locks this process holds at once (each pins a connection of the pool, and the work inside
   * needs connections of its own): keep it well under the pool's size.
   */
  constructor(private readonly db: Queryable, maxLocks = 3) {
    this.slots = Semaphore.makeUnsafe(Math.max(1, maxLocks))
  }
  private readonly slots: Semaphore.Semaphore

  /** Applies pending migrations (see migrations.ts). Run once at startup, before serving. */
  ensureSchema(): Effect.Effect<void, Unavailable> {
    return Effect.asVoid(this.migrated("refuse"))
  }

  /** The migration job of a release, which may be an earlier one than the last. Says at which version the database is. */
  migrateOnce(): Effect.Effect<{ readonly database: number; readonly release: number }, Unavailable> {
    return Effect.map(this.migrated("leave"), (database) => ({ database, release: migrations.length }))
  }

  private migrated(newer: "refuse" | "leave"): Effect.Effect<number, Unavailable> {
    return Effect.tryPromise({
      try: () => migrate(this.db, migrations, newer),
      catch: (cause) => new Unavailable({ cause })
    })
  }

  /** For an instance that leaves the migrating to a job of its own: fails unless every migration is already applied. */
  requireMigrated(): Effect.Effect<void, Unavailable> {
    return Effect.tryPromise({
      try: () => checkMigrated(this.db, migrations),
      catch: (cause) => new Unavailable({ cause })
    })
  }

  // Rows come back as `unknown`: each read decodes them against the table's row schema, so nothing is used undecoded.
  private q(sql: string, params: unknown[] = []): Effect.Effect<unknown[], Unavailable> {
    return Effect.tryPromise({
      try: async () => (await this.db.query(sql, params)).rows,
      catch: failed
    })
  }

  private readonly locks = new KeyedLocks()

  /**
   * One try at the lock: the effect's result if it was had, none if not. The lock and its connection end with the effect,
   * and the effect with them: when Postgres starts again, or another copy of it takes over, another instance may have the
   * lock at once, so what was done under it stops there and fails.
   */
  private lockedOnce<A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<Option.Option<A>, E | Unavailable, R> {
    const tried = Effect.tryPromise({
      try: async () => {
        const conn = await this.db.lease()
        try {
          const { rows } = await conn.query("SELECT pg_try_advisory_lock(hashtextextended($1::text, 0)) AS got", [key])
          if (rows[0]?.got === true) return conn
        } catch (e) {
          conn.release(true)
          throw e
        }
        conn.release()
        return undefined
      },
      catch: failed
    })
    // One try is one acquire (not to be interrupted halfway, so no lock or connection is left behind), the work is the
    // use, and the unlock the release. A try that did not get the lock gives its connection back and the wait between
    // tries is outside it, where it can be interrupted.
    return Effect.acquireUseRelease(
      tried,
      (conn) =>
        conn ?
          Effect.raceFirst(
            Effect.map(effect, Option.some),
            Effect.andThen(
              Effect.promise(() => conn.lost),
              Effect.fail(new Unavailable({ cause: new Error(`the lock ${key} was lost with its connection`) }))
            )
          ) :
          Effect.succeed(Option.none<A>()),
      (conn) =>
        conn === undefined ?
          Effect.void :
          Effect.promise(() =>
            conn.query("SELECT pg_advisory_unlock(hashtextextended($1::text, 0))", [key]).then(
              () => conn.release(),
              () => conn.release(true) // a connection that cannot say it let go is thrown away, which lets go
            )
          )
    )
  }

  /**
   * The lock is an advisory lock of the database, on a connection of its own for as long as the effect runs: Postgres
   * lets it go if that connection dies, and the effect is interrupted then. Taken by trying, with a short wait between
   * tries, so that a waiter holds no connection (a pool full of waiters would leave the holder none for its own queries),
   * and the wait can be interrupted. In this process the callers of one key queue first, so only one of them tries.
   */
  withLock = <A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | Unavailable, R> => {
    // (A field, not a method: the decorators spread the store, which leaves a class's methods behind.)
    const attempt = this.lockedOnce(key, effect)
    const hold = Effect.gen(function*() {
      for (;;) {
        const done = yield* attempt
        if (Option.isSome(done)) return done.value
        yield* Effect.sleep("25 millis")
      }
    })
    return this.locks.with(key, this.slots.withPermits(1)(hold))
  }

  /** One round trip: the pool gives a connection and the server answers. */
  ping = () => this.q("SELECT 1").pipe(Effect.asVoid)

  /** The same lock, tried once: none if this process or another holds it, or this process has no slot left for one. */
  withLockIfFree = <A, E, R>(
    key: string,
    effect: Effect.Effect<A, E, R>
  ): Effect.Effect<Option.Option<A>, E | Unavailable, R> =>
    this.locks.tryWith(key, this.slots.withPermitsIfAvailable(1)(this.lockedOnce(key, effect))).pipe(
      // Not having a slot is not the same as another instance holding the lock: it is said, since nothing else would.
      Effect.tap((got) =>
        Option.isSome(got) && Option.isNone(got.value)
          ? Effect.logWarning(`lock ${key} skipped: this process holds as many locks as it may (maxLocks)`)
          : Effect.void
      ),
      Effect.map((got) => Option.flatten(Option.flatten(got)))
    )

  /** A write and the events it made, together or not at all. */
  private atomically<A>(fn: (q: Queryable["query"]) => Promise<A>): Effect.Effect<A, Unavailable> {
    return Effect.tryPromise({
      try: () => this.db.transaction((tx) => fn(tx.query)),
      catch: failed
    })
  }

  claimWrite = (w: LedgerWrite) =>
    this.q(
      "INSERT INTO write_ledger (tenant, key, run_id, tool) VALUES ($1,$2,$3,$4) ON CONFLICT (tenant, key) DO NOTHING RETURNING key",
      [w.tenant, w.key, w.runId, w.tool]
    ).pipe(
      Effect.flatMap((made) =>
        made.length > 0
          ? Effect.succeed<LedgerClaim>({ state: "claimed" })
          : this.q("SELECT result FROM write_ledger WHERE tenant = $1 AND key = $2", [w.tenant, w.key]).pipe(
            Effect.flatMap(
              Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
                result: Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))
              })))
            ),
            Effect.mapError((cause) => new Unavailable({ cause })),
            Effect.map(([row]): LedgerClaim =>
              row?.result ? { state: "done", result: row.result } : { state: "pending" }
            )
          )
      )
    )
  completeWrite = (tenant: string, key: string, result: Record<string, unknown>) =>
    Effect.asVoid(
      this.q("UPDATE write_ledger SET result = $3::jsonb WHERE tenant = $1 AND key = $2 AND result IS NULL", [
        tenant,
        key,
        JSON.stringify(result)
      ])
    )

  listRuns = (tenant: TenantId, page: RunsPage) =>
    this.q(
      page.before
        ? `SELECT * FROM runs WHERE tenant = $1 AND (started_at, id COLLATE "C") < ($3::timestamptz, $4)
           ORDER BY started_at DESC, id COLLATE "C" DESC LIMIT $2`
        : "SELECT * FROM runs WHERE tenant = $1 ORDER BY started_at DESC, id COLLATE \"C\" DESC LIMIT $2",
      page.before ? [tenant, page.limit, page.before.startedAt, page.before.id] : [tenant, page.limit]
    ).pipe(
      Effect.flatMap(runRows),
      Effect.map((rows) => rows.map(runFrom))
    )
  listUnendedRuns = (tenant?: TenantId, job?: JobId) =>
    this.q(
      // A run from before version 25 has no job until it reports again; whoever asks for a job's checks the ids.
      `SELECT * FROM runs WHERE status NOT IN ('succeeded', 'failed', 'cancelled')
        AND ($1::text IS NULL OR tenant = $1) AND ($2::text IS NULL OR job_id = $2 OR job_id IS NULL)
        ORDER BY started_at`,
      [tenant ?? null, job ?? null]
    ).pipe(
      Effect.flatMap(runRows),
      Effect.map((rows) => rows.map(runFrom))
    )
  countUnendedRuns = (tenant: TenantId, requester: string) =>
    this.q(
      `SELECT count(*)::int AS n FROM runs WHERE status NOT IN ('succeeded', 'failed', 'cancelled')
        AND tenant = $1 AND requester = $2 AND parent IS NULL`,
      [tenant, requester]
    ).pipe(
      Effect.flatMap(countRows),
      // An answer without a row is a fault: taken as 0 it would lift the limit it is asked for.
      Effect.flatMap(([row]) => row ? Effect.succeed(row.n) : Effect.fail(new Unavailable({ cause: "no count" })))
    )
  listA2aTasks = (q: A2aTasksQuery) => {
    const values: unknown[] = [q.tenant, q.requester, `a2a-${q.job}-`]
    const param = (v: unknown) => `$${values.push(v)}`
    const instant = (v: string) => `${param(v)}::timestamptz AT TIME ZONE 'UTC'`
    // The LIKE is what the partial index is for; the id is one of this job's, as `isA2aRunOf` says.
    const where = [
      "tenant = $1 AND requester = $2 AND requester LIKE 'a2a:%'",
      "left(id, length($3)) = $3 AND substr(id, length($3) + 1) ~ '^[0-9a-f]{32}$'",
      ...(q.runId === undefined ? [] : [`id = ${param(q.runId)}`]),
      ...(q.state === undefined ? [] : [`${TASK_STATE} = ${param(q.state)}`]),
      ...(q.since === undefined ? [] : [`${STATUS_AT} >= ${instant(q.since)}`])
    ].join(" AND ")
    const counted = { text: `SELECT count(*)::int AS n FROM runs WHERE ${where}`, values: [...values] }
    const after = q.after === undefined
      ? ""
      : ` AND (${STATUS_AT}, id COLLATE "C") < (${instant(q.after.at)}, ${param(q.after.id)})`
    return Effect.all({
      tasks: this.q(
        `SELECT *, ${STATUS_AT} AT TIME ZONE 'UTC' AS status_at FROM runs WHERE ${where}${after}
          ORDER BY ${STATUS_AT} DESC, id COLLATE "C" DESC LIMIT ${param(q.limit)}`,
        values
      ).pipe(
        Effect.flatMap(taskRows),
        Effect.map((rows) => rows.map((r) => ({ run: runFrom(r), at: iso(r.status_at) })))
      ),
      total: this.q(counted.text, counted.values).pipe(
        Effect.flatMap(countRows),
        Effect.flatMap(([row]) => row ? Effect.succeed(row.n) : Effect.fail(new Unavailable({ cause: "no count" })))
      )
    })
  }
  getRun = (id: RunId) =>
    this.q("SELECT * FROM runs WHERE id = $1", [id]).pipe(
      Effect.flatMap(runRows),
      Effect.map((rows) => rows[0] ? runFrom(rows[0]) : undefined)
    )
  insertRunIfAbsent = (r: Run) =>
    this.atomically(async (query) => {
      const { rows } = await query(
        `${INSERT_RUN} ON CONFLICT (id) DO NOTHING RETURNING id`,
        runValues(r)
      )
      if (rows.length !== 1) return false
      await keepEvents(query, eventsOfReport(undefined, r))
      return true
    })
  upsertRun = (r: Run) =>
    this.atomically(async (query) => {
      // Locked, so the status this report is judged against is the one it replaces.
      const before = await query("SELECT status FROM runs WHERE id = $1 FOR UPDATE", [r.id])
      const known = Schema.decodeUnknownOption(Schema.Struct({ status: RunStatusSchema }))(before.rows[0])
      const { rows } = await query(UPSERT_RUN, runValues(r))
      if (rows.length === 0) return false
      await keepEvents(query, eventsOfReport(Option.getOrUndefined(known), r))
      return true
    })

  /** Moves the waiting runs that may start to `running`, and says which. Only under the lock of the tenant's turns. */
  private async grant(query: Queryable["query"], tenant: TenantId, max: number | undefined) {
    const working = Schema.decodeUnknownSync(WorkingRows)(
      (await query(
        // The rule of domain/turns.ts (isAtWork): not a team whose members at work all wait for a person.
        `WITH teams AS (
             SELECT parent, bool_or(status = 'running') AS at_work FROM runs
             WHERE tenant = $1 AND status IN ('running', 'waiting_approval', 'waiting_input') AND parent IS NOT NULL
             GROUP BY parent)
           SELECT r.job_id, count(*)::int AS n FROM runs r LEFT JOIN teams ON teams.parent = r.id
             WHERE r.tenant = $1 AND r.status = 'running' AND r.parent IS NULL AND coalesce(teams.at_work, true)
             GROUP BY r.job_id`,
        [tenant]
      )).rows
    )
    // Nobody's turn, so who waits need not be read: as often as not when there is a limit.
    if (max !== undefined && working.reduce((sum, r) => sum + r.n, 0) >= max) return []
    const waiting = Schema.decodeUnknownSync(WaitingRows)(
      (await query(
        `SELECT id, job_id, concurrent_runs::float8 AS concurrent_runs FROM runs WHERE tenant = $1 AND status = 'queued' AND asked_at IS NOT NULL
           ORDER BY started_at, id COLLATE "C"`,
        [tenant]
      )).rows
    )
    const next = nextTurns(
      new Map(working.map((r) => [r.job_id ?? "", r.n])),
      waiting.map((r) => ({ id: r.id, job: opt(r.job_id), jobMax: opt(r.concurrent_runs) })),
      max
    )
    if (next.length === 0) return []
    // One that was stopped meanwhile is waiting no longer: its place goes at the next look.
    const { rows } = await query(
      "UPDATE runs SET status = 'running' WHERE id = ANY($1) AND status = 'queued' RETURNING id",
      [[...next]]
    )
    return Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ id: RunIdSchema })))(rows).map((r) => r.id)
  }
  askTurn = (r: Run, limits: TurnLimits) =>
    this.atomically(async (query): Promise<"granted" | "waits" | "refused"> => {
      // Every count and grant of a tenant is made one after the other, so no two take the same place.
      await query(LOCK_TURNS, [r.tenant])
      const before = await query("SELECT status, tenant FROM runs WHERE id = $1 FOR UPDATE", [r.id])
      const known = before.rows[0] === undefined ? undefined : Schema.decodeUnknownSync(StandingRow)(before.rows[0])
      if (known && known.tenant !== r.tenant) return "refused"
      // Its record was closed though its workflow goes on (it was reset): it is not counted, and does not wait for ever.
      if (known && isEnded(known.status)) return "granted"
      const now: Run = { ...r, status: known && known.status !== "queued" ? "running" : "queued" }
      await query(UPSERT_RUN, runValues(now))
      await keepEvents(query, eventsOfReport(known, now))
      if (now.status === "running") return "granted"
      await query("UPDATE runs SET asked_at = coalesce(asked_at, now()), concurrent_runs = $2 WHERE id = $1", [
        r.id,
        limits.job ?? null
      ])
      const granted = await this.grant(query, r.tenant, limits.tenant)
      await keepEvents(query, granted.filter((id) => id !== r.id).map((id) => turnGranted(r.tenant, id)))
      return granted.includes(r.id) ? "granted" : "waits"
    })
  grantTurns = (tenant: TenantId, max: number | undefined) =>
    this.q("SELECT 1 FROM runs WHERE tenant = $1 AND status = 'queued' AND asked_at IS NOT NULL LIMIT 1", [tenant])
      .pipe(
        Effect.flatMap((rows) =>
          rows.length === 0 ? Effect.succeed(0) : this.atomically(async (query) => {
            await query(LOCK_TURNS, [tenant])
            const granted = await this.grant(query, tenant, max)
            await keepEvents(query, granted.map((id) => turnGranted(tenant, id)))
            return granted.length
          })
        )
      )
  listWaitingTenants = () =>
    this.q("SELECT DISTINCT tenant FROM runs WHERE status = 'queued' AND asked_at IS NOT NULL").pipe(
      Effect.flatMap(tenantRows),
      Effect.map((rows) => rows.map((r) => r.tenant))
    )
  countRunsAtWork = (tenant?: TenantId) =>
    this.q(
      `SELECT tenant, count(*)::int AS n FROM runs
         WHERE status IN ('running', 'queued') AND (status = 'running' OR asked_at IS NULL)
         ${tenant === undefined ? "" : "AND tenant = $1"} GROUP BY tenant`,
      tenant === undefined ? [] : [tenant]
    ).pipe(
      Effect.flatMap(tenantCountRows),
      Effect.map((rows) => new Map(rows.map((r) => [r.tenant, r.n])))
    )
  countQueuedRuns = (tenant: TenantId) =>
    this.q("SELECT count(*)::int AS n FROM runs WHERE tenant = $1 AND status = 'queued'", [tenant]).pipe(
      Effect.flatMap(countRows),
      Effect.flatMap(([row]) => row ? Effect.succeed(row.n) : Effect.fail(new Unavailable({ cause: "no count" })))
    )

  listAudit = (runId: RunId) =>
    this.q("SELECT run_id, ts, step, outcome FROM audit WHERE run_id = $1 ORDER BY seq", [runId]).pipe(
      Effect.flatMap(auditRows),
      Effect.map((rows) =>
        rows.map((r): AuditEntry => ({ runId: r.run_id, ts: iso(r.ts), step: r.step, outcome: r.outcome }))
      )
    )
  appendAuditOnce = (e: AuditEntry) =>
    this.atomically(async (query) => {
      // One at a time per run and step, so two that look before either has written cannot both write.
      await query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`audit|${e.runId}|${e.step}`])
      const { rows } = await query(
        `INSERT INTO audit (run_id, ts, step, outcome)
         SELECT $1::text, $2::timestamptz, $3::text, $4::text
         WHERE NOT EXISTS (
           SELECT 1 FROM audit WHERE run_id = $1::text AND step = $3::text AND ts = $2::timestamptz AND outcome = $4::text)
         RETURNING seq`,
        [e.runId, e.ts, e.step, e.outcome]
      )
      return rows.length === 1
    })

  appendAudit = (e: AuditEntry) =>
    this.q("INSERT INTO audit (run_id, ts, step, outcome) VALUES ($1,$2,$3,$4)", [e.runId, e.ts, e.step, e.outcome])
      .pipe(Effect.asVoid)
  appendTenantAudit = (tenant: TenantId, e: TenantAuditEntry) =>
    this.q(...newTenantAudit(tenant, e)).pipe(Effect.asVoid)

  // The entry is kept as text: jsonb cannot hold a NUL character, which a tool's answer can. It is decoded on the way
  // out as on the way in, so a row this version cannot read is an error rather than a wrong shape.
  listRunEvents = (runId: RunId) =>
    this.q("SELECT doc FROM run_events WHERE run_id = $1 ORDER BY seq", [runId]).pipe(
      Effect.flatMap(decodeRows(Schema.Struct({ doc: StoredRunEvent }))),
      Effect.map((rows) => rows.map((r) => r.doc))
    )
  listRunInputs = (runIds: ReadonlyArray<RunId>) =>
    this.q(
      `SELECT doc FROM unnest($1::text[]) AS asked(id) CROSS JOIN LATERAL
         (SELECT doc FROM run_events WHERE run_id = asked.id ORDER BY seq LIMIT 1) AS first
       WHERE length(doc) <= $2`,
      [runIds, MAX_LISTED_INPUT]
    ).pipe(
      Effect.flatMap(decodeRows(Schema.Struct({ doc: StoredRunEvent }))),
      Effect.map((rows) => inputsOf(rows.map((r) => r.doc)))
    )
  appendRunEvent = (e: typeof RunEventSchema.Type) =>
    this.q("INSERT INTO run_events (id, run_id, ts, doc) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING", [
      e.id,
      e.runId,
      e.ts,
      JSON.stringify(e)
    ]).pipe(Effect.asVoid)
  listUncounted = (limit: number) =>
    this.q(
      `SELECT id FROM runs WHERE NOT counted AND status IN ('succeeded', 'failed', 'cancelled')
          AND (ended_at IS NULL OR ended_at < now() - interval '30 seconds')
          AND NOT EXISTS (SELECT 1 FROM tenant_moves m WHERE m.tenant = runs.tenant)
        ORDER BY started_at DESC LIMIT $1`,
      [limit]
    ).pipe(Effect.flatMap(idRows), Effect.map((rows) => rows.map((r) => r.id)))
  countRun = (id: RunId, sums: RunSums) =>
    this.atomically(async (query) => {
      const { rows } = await query(
        `UPDATE runs SET counted = true, ended_at = coalesce(ended_at, $2), job_id = coalesce(job_id, $3)
          WHERE id = $1 AND NOT counted AND status IN ('succeeded', 'failed', 'cancelled')
            AND NOT EXISTS (SELECT 1 FROM tenant_moves m WHERE m.tenant = runs.tenant) RETURNING id`,
        [id, sums.lastAt ?? null, jobOfRun(id) ?? null]
      )
      if (rows.length === 0) return
      for (const u of sums.usage) {
        await query(
          "INSERT INTO run_usage (run_id, provider, model, calls, input_tokens, output_tokens) VALUES ($1,$2,$3,$4,$5,$6)",
          [id, u.provider, u.model, u.calls, u.inputTokens, u.outputTokens]
        )
      }
      for (const a of sums.asked) {
        await query("UPDATE approvals SET asked_at = $3 WHERE id = $1 AND run_id = $2 AND asked_at IS NULL", [
          a.approvalId,
          id,
          a.at
        ])
      }
    })
  readStats = (q: StatsQuery) => this.count(OF_TENANT, [q.tenant, q.bounds, q.job ?? null, q.agent ?? null, q.trials])
  readAllStats = (q: AllStatsQuery) =>
    this.count(OF_ALL, [null, q.bounds, null, null, q.trials]).pipe(Effect.map(byTenant))
  private count = (
    of: typeof OF_TENANT,
    asked: [
      tenant: TenantId | null,
      bounds: ReadonlyArray<string>,
      job: string | null,
      agent: string | null,
      trials: boolean
    ]
  ) => {
    const [tenant, bounds] = asked
    const counted = countedRuns(of)
    const sheet = new StatsSheet(bounds.length - 1)
    /** What a row that is grouped by one of the three is about. */
    const about = (r: { by: number; slot: number | null; job: string | null; agent: string | null }) =>
      r.by === BY_SLOT
        ? sheet.slots[r.slot ?? -1]
        : r.by === BY_JOB
        ? sheet.job(r.job ?? "")
        : sheet.agent(r.agent ?? "")
    const ends = this.q(
      `WITH r AS (${counted})
        SELECT grouping(slot, job, agent) AS by, slot, job, agent, "end",
          (CASE WHEN grouping(agent) = 0 THEN count(*) ELSE count(*) FILTER (WHERE alone) END)::float8 AS n
        FROM r GROUP BY GROUPING SETS ((slot, "end"), (job, "end"), (agent, "end"))`,
      asked
    ).pipe(
      Effect.flatMap(endRows),
      Effect.map((rows) => {
        for (const r of rows) {
          const t = about(r)
          if (t !== undefined && r.n > 0) t.ends[r.end] = r.n
        }
      })
    )
    const times = this.q(
      `WITH r AS (${counted}), alone AS (SELECT * FROM r WHERE alone)
        SELECT grouping(slot, job) * 2 + 1 AS by, slot, job, NULL AS agent,
            percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY seconds) AS p
          FROM alone GROUP BY GROUPING SETS ((slot), (job), ())
        UNION ALL
        SELECT ${BY_AGENT}, NULL, NULL, agent, percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY seconds)
          FROM r GROUP BY agent`,
      asked
    ).pipe(
      Effect.flatMap(timeRows),
      Effect.map((rows) => {
        for (const r of rows) {
          const [median, p95] = r.p ?? []
          const t = r.by === BY_NONE ? sheet.total : about(r)
          if (t !== undefined && typeof median === "number" && typeof p95 === "number") t.seconds = { median, p95 }
        }
      })
    )
    const tokens = this.q(
      `WITH r AS (${counted})
        SELECT grouping(slot, job, agent) AS by, slot, job, agent, provider, model, sum(calls)::float8 AS calls,
          sum(input_tokens)::float8 AS input, sum(output_tokens)::float8 AS output
        FROM r JOIN run_usage u ON u.run_id = r.id
        GROUP BY GROUPING SETS ((slot), (job), (agent), (provider, model))`,
      asked
    ).pipe(
      Effect.flatMap(tokenRows),
      Effect.map((rows) => {
        for (const r of rows) {
          if (r.provider !== null && r.model !== null) {
            const { calls, input: inputTokens, model, output: outputTokens, provider } = r
            sheet.models.push({ provider, model, calls, inputTokens, outputTokens })
          } else {
            const t = about(r)
            if (t !== undefined) Object.assign(t, { inputTokens: r.input, outputTokens: r.output })
          }
        }
      })
    )
    const approvals = this.q(
      `WITH a AS (
          SELECT width_bucket(a.asked_at, $2::timestamptz[]) - 1 AS slot, a.status,
            r.status IN ('succeeded', 'failed', 'cancelled') AS over,
            CASE WHEN a.status <> 'pending' AND a.decided_at IS NOT NULL
              THEN greatest(0, extract(epoch FROM a.decided_at - a.asked_at)) END::float8 AS seconds
          FROM (SELECT * FROM approvals WHERE ${of.is}) a JOIN runs r ON r.id = a.run_id AND r.tenant = a.tenant
          WHERE a.asked_at >= ($2::timestamptz[])[1]
            AND a.asked_at < ($2::timestamptz[])[cardinality($2::timestamptz[])]
            AND ($3::text IS NULL OR coalesce(r.job_id, '') = $3) AND ($4::text IS NULL OR r.agent_id = $4)
            AND ($5 OR NOT r.trial))
        SELECT slot, count(*)::float8 AS asked, (count(*) FILTER (WHERE status = 'approved'))::float8 AS approved,
          (count(*) FILTER (WHERE status = 'rejected'))::float8 AS rejected,
          (count(*) FILTER (WHERE status = 'pending' AND over))::float8 AS expired,
          percentile_cont(0.5) WITHIN GROUP (ORDER BY seconds) AS seconds
        FROM a GROUP BY GROUPING SETS ((slot), ())`,
      asked
    ).pipe(
      Effect.flatMap(askedRows),
      Effect.map((rows) => {
        for (const { seconds, slot, ...counts } of rows) {
          const t = { ...counts, ...(seconds === null ? {} : { seconds }) }
          if (slot === null) sheet.allApprovals = t
          else sheet.approvals[slot] = t
        }
      })
    )
    // Where the runs of before this version are still being counted, the newest of them. One that has just ended is not
    // waited for: it is counted within the minute.
    const since = this.q(
      `SELECT max(started_at) AS at FROM runs WHERE ${of.is} AND NOT counted
          AND status IN ('succeeded', 'failed', 'cancelled')
          AND (ended_at IS NULL OR ended_at < now() - interval '5 minutes') AND started_at >= $2::timestamptz`,
      [tenant, bounds[0]]
    ).pipe(
      Effect.flatMap(sinceRows),
      Effect.map(([row]) => void (sheet.completeFrom = row?.at == null ? undefined : iso(row.at)))
    )
    // Two connections at most, of the pool that all of the API's work shares.
    return Effect.all([ends, times, tokens, approvals, since], { concurrency: 2 }).pipe(Effect.map(() => sheet.done()))
  }
  listApprovals = (tenant: TenantId, status?: Approval["status"]) =>
    this.q(
      `SELECT ${APPROVAL_COLS} FROM approvals WHERE tenant = $1 AND ($2::text IS NULL OR status = $2)
        AND (status <> 'pending' OR NOT EXISTS (SELECT 1 FROM runs WHERE runs.id = approvals.run_id
          AND runs.status IN ('succeeded', 'failed', 'cancelled')))
       ORDER BY status = 'pending' DESC, decided_at DESC NULLS LAST, ${SOONEST_FIRST} LIMIT $3`,
      [tenant, status ?? null, MAX_APPROVALS]
    )
      .pipe(Effect.flatMap(approvalRows), Effect.map((rows) => rows.map(approvalFrom)))
  listUntoldApprovals = (tenant: TenantId) =>
    this.q(
      `SELECT ${APPROVAL_COLS} FROM approvals WHERE tenant = $1 AND ${UNTOLD}
       ORDER BY ${SOONEST_FIRST} LIMIT $2`,
      [tenant, MAX_APPROVALS]
    )
      .pipe(Effect.flatMap(approvalRows), Effect.map((rows) => rows.map(approvalFrom)))
  approvalsTold = (ids: ReadonlyArray<ApprovalId>) =>
    this.q("UPDATE approvals SET told_at = now() WHERE id = ANY($1) AND told_at IS NULL", [ids]).pipe(Effect.asVoid)
  countUntoldApprovals = (tenants: ReadonlyArray<TenantId>, ms: number) =>
    this.q(
      `SELECT tenant, count(*)::int AS n, min(asked_at) AS since FROM approvals WHERE tenant = ANY($1) AND ${UNTOLD}
        AND asked_at <= now() - $2::float8 * interval '1 millisecond' GROUP BY tenant`,
      [tenants, ms]
    ).pipe(
      Effect.flatMap(untoldRows),
      Effect.map((rows) => rows.map((r) => ({ tenant: r.tenant, untold: r.n, since: iso(r.since) })))
    )
  listRunApprovals = (runId: RunId) =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE run_id = $1 ORDER BY id`, [runId])
      .pipe(Effect.flatMap(approvalRows), Effect.map((rows) => rows.map(approvalFrom)))
  getApproval = (id: ApprovalId) =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE id = $1`, [id]).pipe(
      Effect.flatMap(approvalRows),
      Effect.map((rows) => rows[0] ? approvalFrom(rows[0]) : undefined)
    )
  insertApprovalIfAbsent = (a: Approval) =>
    this.atomically(async (query) => {
      const { rows } = await query(
        `INSERT INTO approvals (id, run_id, tenant, requester, amount, status, tool, tool_description, summary, decided_by, decided_at, reason, wait_ms)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13) ON CONFLICT (id) DO NOTHING RETURNING id`,
        [
          a.id,
          a.runId,
          a.tenant,
          a.requester,
          a.amount,
          a.status,
          a.tool ?? null,
          a.toolDescription ?? null,
          json(a.summary),
          a.decidedBy ?? null,
          a.decidedAt ?? null,
          a.reason ?? null,
          a.waitMs ?? null
        ]
      )
      if (rows.length !== 1) return false
      await keepEvents(query, eventsOfNewApproval(a))
      return true
    })
  /** The compare-and-set is the WHERE clause: of two concurrent deciders exactly one gets a row back. */
  decideApproval = (d: Approval) =>
    this.atomically(async (query) => {
      const { rows } = await query(
        `UPDATE approvals SET status = $2, decided_by = $3, decided_at = $4, reason = $5, to_deliver = true WHERE id = $1 AND status = 'pending' RETURNING id`,
        [d.id, d.status, d.decidedBy ?? null, d.decidedAt ?? null, d.reason ?? null]
      )
      if (rows.length !== 1) return false
      if (d.status !== "pending") await keepEvents(query, [approvalDecided({ ...d, status: d.status })])
      return true
    })

  pendingEvents = (limit: number) =>
    this.q(
      `SELECT seq, created_at, taken_by, attempts, doc FROM outbox
        WHERE delivered_at IS NULL
          AND (last_attempt_at IS NULL OR last_attempt_at <=
            now() - (CASE WHEN attempts >= $1 THEN $4::int ELSE attempts * $3::int END) * interval '1 millisecond')
          AND NOT EXISTS ( -- a run's later events stay behind one of its events that waits for its back-off or is parked
            SELECT 1 FROM outbox o
            WHERE o.delivered_at IS NULL AND o.seq < outbox.seq AND o.tenant = outbox.tenant
              AND o.doc->>'runId' = outbox.doc->>'runId'
              AND (o.attempts >= $1
                OR (o.last_attempt_at IS NOT NULL
                  AND o.last_attempt_at > now() - (o.attempts * $3::int) * interval '1 millisecond')))
        ORDER BY attempts >= $1, seq LIMIT $2`,
      [MAX_DELIVERY_ATTEMPTS, limit, RETRY_STEP_MS, PARKED_RETRY_MS]
    ).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({
        seq: Schema.NumberFromString,
        created_at: Schema.instanceOf(Date),
        taken_by: Schema.Array(Schema.String),
        attempts: Schema.Number,
        doc: Schema.Unknown
      })))),
      Effect.mapError((cause) => new Unavailable({ cause })),
      // Each row on its own: one that does not read is parked and said so once, and the rest go on. Its event changed
      // under it, which a person mends, or a newer API of an upgrade kept it, which reads it at the next try.
      Effect.flatMap(Effect.forEach((r) =>
        Option.match(Schema.decodeUnknownOption(DomainEventSchema)(r.doc), {
          onSome: (event) =>
            Effect.succeed<StoredEvent[]>([{
              seq: r.seq,
              at: r.created_at.toISOString(),
              event,
              takenBy: r.taken_by,
              parked: r.attempts >= MAX_DELIVERY_ATTEMPTS
            }]),
          onNone: () =>
            Effect.logError(`outbox event ${r.seq} does not read as a domain event: parked`).pipe(
              Effect.when(Effect.sync(() => r.attempts < MAX_DELIVERY_ATTEMPTS)),
              Effect.andThen(this.q(
                "UPDATE outbox SET attempts = GREATEST(attempts + 1, $2), last_attempt_at = now() WHERE seq = $1",
                [r.seq, MAX_DELIVERY_ATTEMPTS]
              )),
              Effect.as<StoredEvent[]>([])
            )
        })
      )),
      Effect.map((rows) => rows.flat())
    )
  eventTaken = (id: string, handler: string) =>
    this.q("UPDATE outbox SET taken_by = array_append(taken_by, $2) WHERE id = $1 AND NOT ($2 = ANY(taken_by))", [
      id,
      handler
    ]).pipe(Effect.asVoid)
  eventDelivered = (id: string) =>
    this.q("UPDATE outbox SET delivered_at = now() WHERE id = $1", [id]).pipe(Effect.asVoid)
  eventFailed = (id: string) =>
    this.q("UPDATE outbox SET attempts = attempts + 1, last_attempt_at = now() WHERE id = $1 RETURNING attempts", [id])
      .pipe(
        Effect.map((rows) => Number((rows[0] as { attempts?: unknown } | undefined)?.attempts ?? 0))
      )
  countParkedEvents = () =>
    this.q("SELECT count(*)::int AS n FROM outbox WHERE delivered_at IS NULL AND attempts >= $1", [
      MAX_DELIVERY_ATTEMPTS
    ]).pipe(
      Effect.flatMap(countRows),
      Effect.map(([row]) => row?.n ?? 0)
    )
  pruneEvents = (before: string) =>
    this.q("DELETE FROM outbox WHERE delivered_at IS NOT NULL AND created_at < $1 RETURNING seq", [before]).pipe(
      Effect.map((rows) => rows.length)
    )

  listUndelivered = () =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE to_deliver ORDER BY decided_at, id LIMIT 100`)
      .pipe(Effect.flatMap(approvalRows), Effect.map((rows) => rows.map(approvalFrom)))
  markDelivered = (id: ApprovalId) =>
    this.q("UPDATE approvals SET to_deliver = false WHERE id = $1", [id]).pipe(Effect.asVoid)

  listAgents = (tenant: TenantId) =>
    this.q("SELECT doc FROM agents WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(agentDocs)
    )
  upsertAgent = (a: Agent) => this.q(PUT_AGENT, [a.tenant, a.id, json(a), null, null, null]).pipe(Effect.asVoid)
  announceAgent = (a: Agent, served: Served) =>
    this.atomically(async (query) => {
      // One announcement of an agent after the other, a first one included: it has no row to lock yet.
      await query(LOCK_AGENT, [a.tenant, a.id])
      const { rows } = await query(READ_AGENT, [a.tenant, a.id])
      const { by, contested, doc, now, since } = Schema.decodeUnknownSync(AnnouncedRow)(rows[0])
      const known = doc === null ? undefined : {
        agent: doc,
        since: since ?? undefined,
        by: by ?? undefined,
        contestedAt: contested ?? undefined
      }
      const { keep, standing } = announced(known, a, served, now)
      if (keep) {
        const { agent, by, contestedAt, since } = keep
        await query(PUT_AGENT, [a.tenant, a.id, json(agent), since ?? null, contestedAt ?? null, by ?? null])
      }
      return standing
    })

  listAdmissions = (tenant: TenantId) =>
    this.q(
      "SELECT job_id, definition_hash, agent_spec_hash, grants, waived_tools, approved_by, approved_at, bindings_hash, release, integration_versions FROM job_admissions WHERE tenant = $1 ORDER BY job_id",
      [tenant]
    ).pipe(
      Effect.flatMap(admissionRows),
      Effect.map((rows) => rows.map((r): JobAdmission => ({
        tenant,
        jobId: r.job_id,
        definitionHash: r.definition_hash,
        agentSpecHash: opt(r.agent_spec_hash),
        grants: r.grants,
        waivedTools: [...r.waived_tools],
        approvedBy: r.approved_by,
        approvedAt: iso(r.approved_at),
        ...(r.bindings_hash ? { bindingsHash: r.bindings_hash } : {}),
        ...(r.release ? { release: r.release } : {}),
        ...(r.integration_versions ? { integrationVersions: r.integration_versions } : {})
      })))
    )
  putAdmission = (a: JobAdmission) =>
    this.q(
      `INSERT INTO job_admissions (tenant, job_id, definition_hash, agent_spec_hash, grants, waived_tools, approved_by, approved_at, bindings_hash, release, integration_versions) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8,$9,$10,$11::jsonb)
     ON CONFLICT (tenant, job_id) DO UPDATE SET definition_hash = EXCLUDED.definition_hash, agent_spec_hash = EXCLUDED.agent_spec_hash,
       grants = EXCLUDED.grants, waived_tools = EXCLUDED.waived_tools, approved_by = EXCLUDED.approved_by, approved_at = EXCLUDED.approved_at, bindings_hash = EXCLUDED.bindings_hash, release = EXCLUDED.release,
       integration_versions = EXCLUDED.integration_versions`,
      [
        a.tenant,
        a.jobId,
        a.definitionHash,
        a.agentSpecHash ?? null,
        json(a.grants),
        json(a.waivedTools),
        a.approvedBy,
        a.approvedAt,
        a.bindingsHash ?? null,
        a.release ?? null,
        json(a.integrationVersions)
      ]
    ).pipe(Effect.asVoid)
  deleteAdmission = (tenant: TenantId, jobId: JobId) => this.q(...noAdmission(tenant, jobId)).pipe(Effect.asVoid)

  listBindings = (tenant: TenantId) =>
    this.q(
      "SELECT level, scope_id, slot, secret, allow_override, set_by, set_at FROM bindings WHERE tenant = $1 ORDER BY level, scope_id, slot",
      [tenant]
    ).pipe(
      Effect.flatMap(bindingRows),
      Effect.map((rows) => rows.map((r): Binding => ({
        tenant,
        level: r.level,
        scopeId: r.scope_id,
        slot: r.slot,
        secret: r.secret,
        allowOverride: r.allow_override,
        setBy: r.set_by,
        setAt: iso(r.set_at)
      })))
    )
  putBinding = (b: Binding) =>
    this.q(
      `INSERT INTO bindings (tenant, level, scope_id, slot, secret, allow_override, set_by, set_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     ON CONFLICT (tenant, level, scope_id, slot) DO UPDATE SET secret = EXCLUDED.secret, allow_override = EXCLUDED.allow_override,
       set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at`,
      [b.tenant, b.level, b.scopeId, b.slot, b.secret, b.allowOverride, b.setBy, b.setAt]
    ).pipe(Effect.asVoid)
  deleteBinding = (b: Pick<Binding, "tenant" | "level" | "scopeId" | "slot">) =>
    this.q("DELETE FROM bindings WHERE tenant = $1 AND level = $2 AND scope_id = $3 AND slot = $4", [
      b.tenant,
      b.level,
      b.scopeId,
      b.slot
    ]).pipe(Effect.asVoid)

  getMove = (tenant: TenantId) =>
    this.q("SELECT doc FROM tenant_moves WHERE tenant = $1", [tenant]).pipe(
      Effect.flatMap(moveDocs),
      Effect.map(([found]) => found)
    )
  listMoves = () => this.q("SELECT doc FROM tenant_moves ORDER BY tenant COLLATE \"C\"").pipe(Effect.flatMap(moveDocs))
  setMove = (from: MoveState | undefined, move: TenantMove) =>
    this.q(
      from === undefined
        ? "INSERT INTO tenant_moves (tenant, state, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant) DO NOTHING RETURNING tenant"
        : "UPDATE tenant_moves SET state = $2, doc = $3::jsonb WHERE tenant = $1 AND state = $4 RETURNING tenant",
      [move.tenant, move.state, json(move), ...(from === undefined ? [] : [from])]
    ).pipe(Effect.map((rows) => rows.length === 1))
  endMove = (tenant: TenantId, from: MoveState) =>
    this.q("DELETE FROM tenant_moves WHERE tenant = $1 AND state = $2 RETURNING tenant", [tenant, from]).pipe(
      Effect.map((rows) => rows.length === 1)
    )

  listGrants = () =>
    this.q("SELECT doc FROM plugin_grants ORDER BY tenant, server_id").pipe(
      Effect.flatMap(grantDocs)
    )
  putGrant = (g: Grant) =>
    this.q(
      `INSERT INTO plugin_grants (tenant, server_id, revision, doc) VALUES ($1,$2,$3,$4::jsonb)
     ON CONFLICT (tenant, server_id) DO UPDATE SET revision = EXCLUDED.revision, doc = EXCLUDED.doc`,
      [g.tenant, g.serverId, g.revision, json(g)]
    ).pipe(Effect.asVoid)
  deleteGrant = (g: Pick<Grant, "tenant" | "serverId" | "revision">) =>
    this.q("DELETE FROM plugin_grants WHERE tenant = $1 AND server_id = $2 AND revision = $3", [
      g.tenant,
      g.serverId,
      g.revision
    ]).pipe(Effect.asVoid)
  listToolHosts = () =>
    this.q(
      `SELECT tenant, host, servers, (extract(epoch FROM now() - heard_at) * 1000)::float8 AS "unheardMs"
       FROM tool_hosts ORDER BY tenant COLLATE "C", host COLLATE "C"`
    ).pipe(Effect.flatMap(toolHostRows))
  // One statement, which sees the rows as they were before it: only this machine's installer writes its row.
  putToolHost = (h: Omit<ToolHost, "unheardMs">) =>
    this.q(
      `WITH before AS (SELECT servers FROM tool_hosts WHERE tenant = $1 AND host = $2),
         gone AS (DELETE FROM tool_hosts WHERE tenant = $1 AND (
           CASE WHEN host = $2 THEN $3::jsonb = '{}' ELSE heard_at < now() - $4::int * interval '1 millisecond' END)
           RETURNING host),
         kept AS (INSERT INTO tool_hosts (tenant, host, heard_at, servers)
           SELECT $1, $2, now(), $3::jsonb WHERE $3::jsonb <> '{}'
           ON CONFLICT (tenant, host) DO UPDATE SET heard_at = EXCLUDED.heard_at, servers = EXCLUDED.servers)
       SELECT coalesce((SELECT servers FROM before), '{}') <> $3::jsonb OR EXISTS (SELECT 1 FROM gone) AS changed`,
      [h.tenant, h.host, json(h.servers), GONE_MS]
    ).pipe(Effect.map((rows) => (rows[0] as { changed: boolean }).changed))

  listIntegrations = (tenant: TenantId) =>
    this.q("SELECT doc FROM api_integrations WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(integrationDocs)
    )
  insertIntegration = (i: ApiIntegration) => this.q(...newIntegration(i)).pipe(Effect.map((rows) => rows.length === 1))
  updateIntegration = (i: ApiIntegration) =>
    this.q(...integrationAgain(i)).pipe(Effect.map((rows) => rows.length === 1))
  deleteIntegration = (tenant: TenantId, id: string) =>
    this.q("DELETE FROM api_integrations WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)

  insertVersion = (v: DefinitionVersion) =>
    this.q(
      `INSERT INTO definition_versions (tenant, kind, hash, name, content, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT (tenant, kind, hash) DO NOTHING RETURNING hash`,
      [v.tenant, v.kind, v.hash, v.name, json(v.content), v.createdBy, v.createdAt]
    ).pipe(Effect.map((rows) => rows.length === 1))
  getVersion = (tenant: TenantId, kind: DefinitionKind, hash: string) =>
    this.q(
      "SELECT tenant, kind, hash, name, content, created_by, created_at FROM definition_versions WHERE tenant = $1 AND kind = $2 AND hash = $3",
      [tenant, kind, hash]
    ).pipe(
      Effect.flatMap(versionRows),
      Effect.flatMap(([row]): Effect.Effect<StoredVersion | undefined, Unavailable> => {
        if (!row) return Effect.succeed(undefined)
        const version: StoredVersion = { ...versionMeta(row), content: row.content }
        // The hash is the promise: content someone changed underneath is not handed out as that version.
        return intact(version)
          ? Effect.succeed(version)
          : Effect.fail(unreadable(`stored ${kind} ${hash} does not match its hash`))
      })
    )
  /** Only what the list shows: the content of a version is read one at a time, by its hash. */
  listVersions = (tenant: TenantId, kind: DefinitionKind, name: string) =>
    this.q(
      "SELECT tenant, kind, hash, name, created_by, created_at FROM definition_versions WHERE tenant = $1 AND kind = $2 AND name = $3 ORDER BY created_at DESC, hash",
      [tenant, kind, name]
    ).pipe(Effect.flatMap(versionMetaRows), Effect.map((rows) => rows.map(versionMeta)))

  listSkillDefinitions = (tenant: TenantId) =>
    this.q("SELECT doc FROM skill_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(skillDefinitionDocs)
    )
  insertSkillDefinition = (d: SkillDefinition) => this.q(...newSkill(d)).pipe(Effect.map((rows) => rows.length === 1))
  updateSkillDefinition = (d: SkillDefinition) =>
    this.q("UPDATE skill_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id", [
      d.tenant,
      d.id,
      json(d)
    ]).pipe(Effect.map((rows) => rows.length === 1))
  deleteSkillDefinition = (tenant: TenantId, id: string) =>
    this.q("DELETE FROM skill_definitions WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)
  listPeerDefinitions = (tenant: TenantId) =>
    this.q("SELECT doc FROM peer_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(peerDefinitionDocs)
    )
  insertPeerDefinition = (d: PeerDefinition) => this.q(...newPeer(d)).pipe(Effect.map((rows) => rows.length === 1))
  updatePeerDefinition = (d: PeerDefinition) =>
    this.q("UPDATE peer_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id", [
      d.tenant,
      d.id,
      json(d)
    ]).pipe(Effect.map((rows) => rows.length === 1))
  deletePeerDefinition = (tenant: TenantId, id: string) =>
    this.q("DELETE FROM peer_definitions WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)
  listAgentDefinitions = (tenant: TenantId) =>
    this.q("SELECT doc FROM agent_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(agentDefinitionDocs)
    )
  insertAgentDefinition = (d: AgentDefinition) => this.q(...newAgent(d)).pipe(Effect.map((rows) => rows.length === 1))
  updateAgentDefinition = (d: AgentDefinition) =>
    this.q("UPDATE agent_definitions SET doc = $3::jsonb WHERE tenant = $1 AND id = $2 RETURNING id", [
      d.tenant,
      d.id,
      json(d)
    ]).pipe(Effect.map((rows) => rows.length === 1))
  deleteAgentDefinition = (tenant: TenantId, id: string) =>
    this.q("DELETE FROM agent_definitions WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)
  deleteAgent = (tenant: TenantId, id: string) =>
    this.q("DELETE FROM agents WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)

  listJobDefinitions = (tenant: TenantId) =>
    this.q("SELECT doc FROM job_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.flatMap(jobDefinitionDocs)
    )
  listAllJobDefinitions = () =>
    this.q("SELECT doc FROM job_definitions ORDER BY id", []).pipe(
      Effect.flatMap(jobDefinitionDocs)
    )
  getJobDefinition = (id: string) =>
    this.q("SELECT doc FROM job_definitions WHERE id = $1", [id]).pipe(
      Effect.flatMap(jobDefinitionDocs),
      Effect.map(([found]) => found)
    )
  insertJobDefinition = (d: JobDefinition) => this.q(...newJob(d)).pipe(Effect.map((rows) => rows.length === 1))
  updateJobDefinition = (d: JobDefinition) =>
    this.q("UPDATE job_definitions SET doc = $3::jsonb WHERE id = $1 AND tenant = $2 RETURNING id", [
      d.id,
      d.tenant,
      json(d)
    ]).pipe(Effect.map((rows) => rows.length === 1))
  deleteJobDefinition = (tenant: TenantId, id: JobId) =>
    this.atomically(async (query) => {
      await query("DELETE FROM job_definitions WHERE tenant = $1 AND id = $2", [tenant, id])
      await query(...noBindings(tenant, id))
    })

  listPackInstalls = (tenant: TenantId) =>
    this.q("SELECT doc FROM pack_installs WHERE tenant = $1 ORDER BY pack_id", [tenant]).pipe(
      Effect.flatMap(packInstallDocs)
    )
  installPack = (w: PackWrite) =>
    this.atomically(async (query) => {
      const add = async ([text, params]: Statement) => {
        if ((await query(text, params)).rows.length !== 1) throw new Taken()
      }
      const { packId, tenant } = w.install
      // The record first: a second install of the pack waits here for the first, and then finds it.
      await add(
        w.upgrade
          ? [
            "UPDATE pack_installs SET doc = $3::jsonb WHERE tenant = $1 AND pack_id = $2 AND doc = $4::jsonb RETURNING pack_id",
            [tenant, packId, json(w.install), json(w.upgrade.from)]
          ]
          : [
            "INSERT INTO pack_installs (tenant, pack_id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, pack_id) DO NOTHING RETURNING pack_id",
            [tenant, packId, json(w.install)]
          ]
      )
      for (const p of w.upgrade?.removed ?? []) {
        for (const statement of withoutPart(tenant, p)) await query(...statement)
      }
      for (const statement of w.upgrade ? newContent(w.upgrade.changed) : []) await add(statement)
      for (const i of w.integrations) await add(newIntegration(i))
      for (const d of w.skills) await add(newSkill(d))
      for (const d of w.agents) await add(newAgent(d))
      for (const d of w.jobs) {
        await add(newJob(d))
        await query(...noAdmission(d.tenant, d.id))
      }
      await query(...newTenantAudit(tenant, w.audit))
      return true
    }).pipe(Effect.catch((e) => e.cause instanceof Taken ? Effect.succeed(false) : Effect.fail(e)))
  removePack = (install: PackInstall, audit: TenantAuditEntry) =>
    this.atomically(async (query) => {
      const { packId, parts, tenant } = install
      const gone = await query(
        "DELETE FROM pack_installs WHERE tenant = $1 AND pack_id = $2 AND doc = $3::jsonb RETURNING pack_id",
        [tenant, packId, json(install)]
      )
      if (gone.rows.length !== 1) return false
      for (const p of parts) {
        for (const statement of withoutPart(tenant, p)) await query(...statement)
      }
      await query(...newTenantAudit(tenant, audit))
      return true
    })
  detachPack = (tenant: TenantId, packId: string, audit: TenantAuditEntry) =>
    this.atomically(async (query) => {
      const gone = await query("DELETE FROM pack_installs WHERE tenant = $1 AND pack_id = $2 RETURNING pack_id", [
        tenant,
        packId
      ])
      if (gone.rows.length === 1) await query(...newTenantAudit(tenant, audit))
      return gone.rows.length === 1
    })
  listPackUploads = (tenant: TenantId) =>
    this.q("SELECT doc FROM pack_uploads WHERE tenant = $1 ORDER BY id", [tenant]).pipe(Effect.flatMap(packUploadDocs))
  putPackUpload = (u: PackUpload, audit: TenantAuditEntry) =>
    this.atomically(async (query) => {
      await query(
        `INSERT INTO pack_uploads (tenant, id, doc) VALUES ($1,$2,$3::jsonb)
         ON CONFLICT (tenant, id) DO UPDATE SET doc = EXCLUDED.doc`,
        [u.tenant, u.id, json(u)]
      )
      await query(...newTenantAudit(u.tenant, audit))
    })
  deletePackUpload = (tenant: TenantId, id: string, audit: TenantAuditEntry) =>
    this.atomically(async (query) => {
      const gone = await query("DELETE FROM pack_uploads WHERE tenant = $1 AND id = $2 RETURNING id", [tenant, id])
      if (gone.rows.length === 1) await query(...newTenantAudit(tenant, audit))
      return gone.rows.length === 1
    })

  insertReleaseTest = (t: ReleaseTest) =>
    this.q(
      "INSERT INTO release_tests (run_id, tenant, job_id, release, tested_by, tested_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [t.runId, t.tenant, t.jobId, t.release, t.by, t.at]
    ).pipe(Effect.asVoid)
  listReleaseTests = (tenant: TenantId, jobId: JobId) =>
    this.q(
      "SELECT run_id, tenant, job_id, release, tested_by, tested_at FROM release_tests WHERE tenant = $1 AND job_id = $2 ORDER BY tested_at DESC, run_id",
      [tenant, jobId]
    ).pipe(
      Effect.flatMap(releaseTestRows),
      Effect.map((rows) =>
        rows.map((r): ReleaseTest => ({
          tenant: r.tenant,
          jobId: r.job_id,
          release: r.release,
          runId: r.run_id,
          by: r.tested_by,
          at: iso(r.tested_at)
        }))
      )
    )

  saveAgentTest = (t: AgentTestRef) =>
    this.q(
      `INSERT INTO agent_tests (tenant, agent_id, id, version, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (tenant, agent_id, id) DO UPDATE SET version = EXCLUDED.version, created_by = EXCLUDED.created_by,
       created_at = EXCLUDED.created_at`,
      [t.tenant, t.agentId, t.id, t.version, t.createdBy, t.createdAt]
    ).pipe(Effect.asVoid)
  listAgentTests = (tenant: TenantId, agentId: string) =>
    this.q(
      "SELECT tenant, agent_id, id, version, created_by, created_at FROM agent_tests WHERE tenant = $1 AND agent_id = $2 ORDER BY id",
      [tenant, agentId]
    ).pipe(
      Effect.flatMap(agentTestRows),
      Effect.map((rows) =>
        rows.map((r): AgentTestRef => ({
          tenant: r.tenant,
          agentId: r.agent_id,
          id: r.id,
          version: r.version,
          createdBy: r.created_by,
          createdAt: iso(r.created_at)
        }))
      )
    )
  deleteAgentTest = (tenant: TenantId, agentId: string, id: string) =>
    this.q("DELETE FROM agent_tests WHERE tenant = $1 AND agent_id = $2 AND id = $3 RETURNING id", [
      tenant,
      agentId,
      id
    ])
      .pipe(Effect.map((rows) => rows.length === 1))
  insertTestRun = (t: TestRun) =>
    this.q(
      `INSERT INTO test_runs (run_id, tenant, agent_id, test_id, test_version, agent_version, tested_by, tested_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [t.runId, t.tenant, t.agentId, t.testId, t.testVersion, t.agentVersion, t.by, t.at]
    ).pipe(Effect.asVoid)
  listTestRuns = (tenant: TenantId, agentId: string) =>
    this.q(
      `SELECT run_id, tenant, agent_id, test_id, test_version, agent_version, tested_by, tested_at FROM test_runs
       WHERE tenant = $1 AND agent_id = $2 ORDER BY tested_at DESC, run_id`,
      [tenant, agentId]
    ).pipe(
      Effect.flatMap(testRunRows),
      Effect.map((rows) =>
        rows.map((r): TestRun => ({
          tenant: r.tenant,
          agentId: r.agent_id,
          testId: r.test_id,
          testVersion: r.test_version,
          agentVersion: r.agent_version,
          runId: r.run_id,
          by: r.tested_by,
          at: iso(r.tested_at)
        }))
      )
    )

  // A missing row means "never configured": separation of duties on, and the default cap, on.
  // The cap is a bigint within the safe integers (the table checks it), so float8 reads it exactly.
  getSettings = (tenant: TenantId) =>
    this.q(
      "SELECT separation_of_duties, amount_capped, amount_cap::float8 AS amount_cap FROM tenant_settings WHERE tenant = $1",
      [tenant]
    ).pipe(
      Effect.flatMap(settingsRows),
      Effect.map(([row]): TenantSettings =>
        row
          ? {
            tenant,
            separationOfDuties: row.separation_of_duties,
            amountCapped: row.amount_capped,
            amountCap: row.amount_cap
          }
          : { tenant, separationOfDuties: true, amountCapped: true, amountCap: DEFAULT_AMOUNT_CAP }
      )
    )
  putSettings = (s: TenantSettings) =>
    this.q(
      `INSERT INTO tenant_settings (tenant, separation_of_duties, amount_capped, amount_cap) VALUES ($1,$2,$3,$4)
       ON CONFLICT (tenant) DO UPDATE SET separation_of_duties = EXCLUDED.separation_of_duties,
       amount_capped = EXCLUDED.amount_capped, amount_cap = EXCLUDED.amount_cap`,
      [s.tenant, s.separationOfDuties, s.amountCapped, s.amountCap]
    ).pipe(Effect.asVoid)
}
