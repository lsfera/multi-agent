import { Effect, Schema } from "effect"
import { Unavailable } from "./errors"
import type { AgentDefinition, DefinitionVersion, JobDefinition, Store } from "./store"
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
} from "./types"

import { RunEventSchema } from "@agent-platform/contracts"
import { migrate, migrations, type Queryable } from "./migrations"
export type { Queryable } from "./migrations"

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v))
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v))
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v)

const runFrom = (r: any): Run => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: r.id,
  tenant: r.tenant,
  agentId: r.agent_id,
  status: r.status,
  outcome: opt(r.outcome),
  startedAt: iso(r.started_at),
  requester: r.requester,
  summary: r.summary
})
const approvalFrom = (r: any): Approval => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: r.id,
  runId: r.run_id,
  tenant: r.tenant,
  requester: r.requester,
  amount: Number(r.amount),
  status: r.status,
  tool: opt(r.tool),
  toolDescription: opt(r.tool_description),
  summary: opt(r.summary),
  decidedBy: opt(r.decided_by),
  decidedAt: r.decided_at === null ? undefined : iso(r.decided_at),
  reason: opt(r.reason)
})

const versionFrom = (r: any): DefinitionVersion => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  tenant: r.tenant,
  kind: r.kind,
  hash: r.hash,
  name: r.name,
  content: r.content,
  createdBy: r.created_by,
  createdAt: iso(r.created_at)
})

const APPROVAL_COLS =
  "id, run_id, tenant, requester, amount::float8 AS amount, status, tool, tool_description, summary, decided_by, decided_at, reason"

const StoredRunEvent = Schema.fromJsonString(RunEventSchema)

export class PostgresStore implements Store {
  constructor(private readonly db: Queryable) {}

  /** Applies pending migrations (see migrations.ts). Run once at startup, before serving. */
  ensureSchema(): Effect.Effect<void, Unavailable> {
    return Effect.tryPromise({ try: () => migrate(this.db, migrations), catch: (cause) => new Unavailable({ cause }) })
  }

  private q(sql: string, params: unknown[] = []): Effect.Effect<any[], Unavailable> { // eslint-disable-line @typescript-eslint/no-explicit-any
    return Effect.tryPromise({
      try: async () => (await this.db.query(sql, params)).rows,
      catch: (cause) => new Unavailable({ cause })
    })
  }

  listRuns = (tenant: string) =>
    this.q("SELECT * FROM runs WHERE tenant = $1 ORDER BY started_at DESC", [tenant]).pipe(
      Effect.map((rows) => rows.map(runFrom))
    )
  getRun = (id: string) =>
    this.q("SELECT * FROM runs WHERE id = $1", [id]).pipe(Effect.map((rows) => rows[0] ? runFrom(rows[0]) : undefined))
  upsertRun = (r: Run) =>
    this.q(
      `INSERT INTO runs (id, tenant, agent_id, status, outcome, started_at, requester, summary) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, outcome = EXCLUDED.outcome, summary = EXCLUDED.summary
     WHERE runs.tenant = EXCLUDED.tenant`, // a run id never moves between tenants
      [r.id, r.tenant, r.agentId, r.status, r.outcome ?? null, r.startedAt, r.requester, json(r.summary)]
    ).pipe(Effect.asVoid)

  listAudit = (runId: string) =>
    this.q("SELECT run_id, ts, step, outcome FROM audit WHERE run_id = $1 ORDER BY seq", [runId]).pipe(
      Effect.map((rows) =>
        rows.map((r): AuditEntry => ({ runId: r.run_id, ts: iso(r.ts), step: r.step, outcome: r.outcome }))
      )
    )
  appendAudit = (e: AuditEntry) =>
    this.q("INSERT INTO audit (run_id, ts, step, outcome) VALUES ($1,$2,$3,$4)", [e.runId, e.ts, e.step, e.outcome])
      .pipe(Effect.asVoid)

  // The entry is kept as text: jsonb cannot hold a NUL character, which a tool's answer can. It is decoded on the way
  // out as on the way in, so a row this version cannot read is an error rather than a wrong shape.
  listRunEvents = (runId: string) =>
    this.q("SELECT doc FROM run_events WHERE run_id = $1 ORDER BY seq", [runId]).pipe(
      Effect.flatMap((rows) =>
        Schema.decodeUnknownEffect(Schema.Array(StoredRunEvent))(rows.map((r) => r.doc)).pipe(
          Effect.mapError((cause) => new Unavailable({ cause }))
        )
      ),
      Effect.map((events) => [...events])
    )
  appendRunEvent = (e: typeof RunEventSchema.Type) =>
    this.q("INSERT INTO run_events (id, run_id, ts, doc) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING", [
      e.id,
      e.runId,
      e.ts,
      JSON.stringify(e)
    ]).pipe(Effect.asVoid)
  listApprovals = (tenant: string, status?: Approval["status"]) =>
    this.q(
      `SELECT ${APPROVAL_COLS} FROM approvals WHERE tenant = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id`,
      [tenant, status ?? null]
    )
      .pipe(Effect.map((rows) => rows.map(approvalFrom)))
  listRunApprovals = (runId: string) =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE run_id = $1 ORDER BY id`, [runId])
      .pipe(Effect.map((rows) => rows.map(approvalFrom)))
  getApproval = (id: string) =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE id = $1`, [id]).pipe(
      Effect.map((rows) => rows[0] ? approvalFrom(rows[0]) : undefined)
    )
  insertApprovalIfAbsent = (a: Approval) =>
    this.q(
      `INSERT INTO approvals (id, run_id, tenant, requester, amount, status, tool, tool_description, summary, decided_by, decided_at, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12) ON CONFLICT (id) DO NOTHING RETURNING id`,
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
        a.reason ?? null
      ]
    ).pipe(Effect.map((rows) => rows.length === 1))
  /** The compare-and-set is the WHERE clause: of two concurrent deciders exactly one gets a row back. */
  decideApproval = (d: Approval) =>
    this.q(
      `UPDATE approvals SET status = $2, decided_by = $3, decided_at = $4, reason = $5 WHERE id = $1 AND status = 'pending' RETURNING id`,
      [d.id, d.status, d.decidedBy ?? null, d.decidedAt ?? null, d.reason ?? null]
    ).pipe(Effect.map((rows) => rows.length === 1))

  listAgents = (tenant: string) =>
    this.q("SELECT doc FROM agents WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.map((rows) => rows.map((r): Agent => r.doc))
    )
  upsertAgent = (a: Agent) =>
    this.q(
      "INSERT INTO agents (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO UPDATE SET doc = EXCLUDED.doc",
      [a.tenant, a.id, json(a)]
    ).pipe(Effect.asVoid)

  listAdmissions = (tenant: string) =>
    this.q(
      "SELECT job_id, definition_hash, agent_spec_hash, grants, waived_tools, approved_by, approved_at, bindings_hash, release, integration_versions FROM job_admissions WHERE tenant = $1 ORDER BY job_id",
      [tenant]
    ).pipe(
      Effect.map((rows) => rows.map((r): JobAdmission => ({
        tenant,
        jobId: r.job_id,
        definitionHash: r.definition_hash,
        agentSpecHash: opt(r.agent_spec_hash),
        grants: r.grants,
        waivedTools: r.waived_tools,
        approvedBy: r.approved_by,
        approvedAt: iso(r.approved_at),
        ...(r.bindings_hash ? { bindingsHash: r.bindings_hash as string } : {}),
        ...(r.release ? { release: r.release as string } : {}),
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
  deleteAdmission = (tenant: string, jobId: string) =>
    this.q("DELETE FROM job_admissions WHERE tenant = $1 AND job_id = $2", [tenant, jobId]).pipe(Effect.asVoid)

  listBindings = (tenant: string) =>
    this.q(
      "SELECT level, scope_id, slot, secret, allow_override, set_by, set_at FROM bindings WHERE tenant = $1 ORDER BY level, scope_id, slot",
      [tenant]
    ).pipe(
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

  listGrants = () =>
    this.q("SELECT doc FROM plugin_grants ORDER BY tenant, server_id").pipe(
      Effect.map((rows) => rows.map((r): Grant => r.doc))
    )
  putGrant = (g: Grant) =>
    this.q(
      `INSERT INTO plugin_grants (tenant, server_id, revision, doc) VALUES ($1,$2,$3,$4::jsonb)
     ON CONFLICT (tenant, server_id) DO UPDATE SET revision = EXCLUDED.revision, doc = EXCLUDED.doc`,
      [g.tenant, g.serverId, g.revision, json(g)]
    ).pipe(Effect.asVoid)
  updateGrant = (g: Grant) =>
    this.q(
      "UPDATE plugin_grants SET doc = $4::jsonb WHERE tenant = $1 AND server_id = $2 AND revision = $3 RETURNING tenant",
      [g.tenant, g.serverId, g.revision, json(g)]
    ).pipe(Effect.map((rows) => rows.length === 1))
  deleteGrant = (g: Pick<Grant, "tenant" | "serverId" | "revision">) =>
    this.q("DELETE FROM plugin_grants WHERE tenant = $1 AND server_id = $2 AND revision = $3", [
      g.tenant,
      g.serverId,
      g.revision
    ]).pipe(Effect.asVoid)

  listIntegrations = (tenant: string) =>
    this.q("SELECT doc FROM api_integrations WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.map((rows) => rows.map((r): ApiIntegration => r.doc))
    )
  insertIntegration = (i: ApiIntegration) =>
    this.q(
      "INSERT INTO api_integrations (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
      [i.tenant, i.id, json(i)]
    ).pipe(Effect.map((rows) => rows.length === 1))
  deleteIntegration = (tenant: string, id: string) =>
    this.q("DELETE FROM api_integrations WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)

  insertVersion = (v: DefinitionVersion) =>
    this.q(
      `INSERT INTO definition_versions (tenant, kind, hash, name, content, created_by, created_at)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT (tenant, kind, hash) DO NOTHING RETURNING hash`,
      [v.tenant, v.kind, v.hash, v.name, json(v.content), v.createdBy, v.createdAt]
    ).pipe(Effect.map((rows) => rows.length === 1))
  getVersion = (tenant: string, kind: DefinitionKind, hash: string) =>
    this.q("SELECT * FROM definition_versions WHERE tenant = $1 AND kind = $2 AND hash = $3", [tenant, kind, hash])
      .pipe(
        Effect.map((rows) => rows[0] ? versionFrom(rows[0]) : undefined)
      )
  listVersions = (tenant: string, kind: DefinitionKind, name: string) =>
    this.q(
      "SELECT * FROM definition_versions WHERE tenant = $1 AND kind = $2 AND name = $3 ORDER BY created_at DESC, hash",
      [tenant, kind, name]
    ).pipe(Effect.map((rows) => rows.map(versionFrom)))

  listAgentDefinitions = (tenant: string) =>
    this.q("SELECT doc FROM agent_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.map((rows) => rows.map((r): AgentDefinition => r.doc))
    )
  insertAgentDefinition = (d: AgentDefinition) =>
    this.q(
      "INSERT INTO agent_definitions (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO NOTHING RETURNING id",
      [d.tenant, d.id, json(d)]
    ).pipe(Effect.map((rows) => rows.length === 1))
  deleteAgentDefinition = (tenant: string, id: string) =>
    this.q("DELETE FROM agent_definitions WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)
  deleteAgent = (tenant: string, id: string) =>
    this.q("DELETE FROM agents WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)

  listJobDefinitions = (tenant: string) =>
    this.q("SELECT doc FROM job_definitions WHERE tenant = $1 ORDER BY id", [tenant]).pipe(
      Effect.map((rows) => rows.map((r): JobDefinition => r.doc))
    )
  listAllJobDefinitions = () =>
    this.q("SELECT doc FROM job_definitions ORDER BY id", []).pipe(
      Effect.map((rows) => rows.map((r): JobDefinition => r.doc))
    )
  insertJobDefinition = (d: JobDefinition) =>
    this.q(
      "INSERT INTO job_definitions (id, tenant, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (id) DO NOTHING RETURNING id",
      [d.id, d.tenant, json(d)]
    ).pipe(Effect.map((rows) => rows.length === 1))
  deleteJobDefinition = (tenant: string, id: string) =>
    this.q("DELETE FROM job_definitions WHERE tenant = $1 AND id = $2", [tenant, id]).pipe(Effect.asVoid)

  // A missing row means "never configured": the safe default is separation of duties ON.
  getSettings = (tenant: string) =>
    this.q("SELECT separation_of_duties FROM tenant_settings WHERE tenant = $1", [tenant]).pipe(
      Effect.map((rows): TenantSettings => ({
        tenant,
        separationOfDuties: rows[0] ? rows[0].separation_of_duties : true
      }))
    )
  putSettings = (s: TenantSettings) =>
    this.q(
      "INSERT INTO tenant_settings (tenant, separation_of_duties) VALUES ($1,$2) ON CONFLICT (tenant) DO UPDATE SET separation_of_duties = EXCLUDED.separation_of_duties",
      [s.tenant, s.separationOfDuties]
    ).pipe(Effect.asVoid)
}
