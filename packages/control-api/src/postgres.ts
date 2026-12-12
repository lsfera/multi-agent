import { Effect } from "effect";
import { Unavailable } from "./errors";
import type { Store } from "./store";
import type { Agent, Approval, AuditEntry, Run, TenantSettings } from "./types";

/** What the adapter needs from a driver. `pg.Pool` satisfies it; so does PGlite (real Postgres in-process, used in tests). */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

/**
 * Schema. Every statement is idempotent and runs on its own (no migration tool yet [lean: add one before a second schema version]).
 * Audit is append-only at the database level: a trigger rejects UPDATE, DELETE and TRUNCATE, so immutability does not rest on app code alone.
 * Amounts are numeric (exact); selects cast to float8 because the API type is `number` (fine for display and policy thresholds).
 */
export const schemaStatements: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS runs (
     id text PRIMARY KEY, tenant text NOT NULL, agent_id text NOT NULL, status text NOT NULL, outcome text,
     started_at timestamptz NOT NULL, requester text NOT NULL, summary jsonb NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS runs_tenant_started ON runs (tenant, started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS audit (
     seq bigserial PRIMARY KEY, run_id text NOT NULL, ts timestamptz NOT NULL, step text NOT NULL, outcome text NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS audit_run ON audit (run_id, seq)`,
  `CREATE OR REPLACE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'audit is append-only'; END $$`,
  `DROP TRIGGER IF EXISTS audit_no_change ON audit`,
  `CREATE TRIGGER audit_no_change BEFORE UPDATE OR DELETE ON audit FOR EACH ROW EXECUTE FUNCTION audit_is_append_only()`,
  `DROP TRIGGER IF EXISTS audit_no_truncate ON audit`,
  `CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON audit FOR EACH STATEMENT EXECUTE FUNCTION audit_is_append_only()`,
  `CREATE TABLE IF NOT EXISTS approvals (
     id text PRIMARY KEY, run_id text NOT NULL, tenant text NOT NULL, requester text NOT NULL, amount numeric NOT NULL,
     status text NOT NULL, tool text, tool_description text, summary jsonb, decided_by text, decided_at timestamptz, reason text)`,
  `CREATE INDEX IF NOT EXISTS approvals_tenant_status ON approvals (tenant, status)`,
  `CREATE TABLE IF NOT EXISTS agents (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL, PRIMARY KEY (tenant, id))`,
  `CREATE TABLE IF NOT EXISTS tenant_settings (tenant text PRIMARY KEY, separation_of_duties boolean NOT NULL)`,
];

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v));
const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);

const runFrom = (r: any): Run => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: r.id, tenant: r.tenant, agentId: r.agent_id, status: r.status, outcome: opt(r.outcome),
  startedAt: iso(r.started_at), requester: r.requester, summary: r.summary,
});
const approvalFrom = (r: any): Approval => ({ // eslint-disable-line @typescript-eslint/no-explicit-any
  id: r.id, runId: r.run_id, tenant: r.tenant, requester: r.requester, amount: Number(r.amount), status: r.status,
  tool: opt(r.tool), toolDescription: opt(r.tool_description), summary: opt(r.summary),
  decidedBy: opt(r.decided_by), decidedAt: r.decided_at === null ? undefined : iso(r.decided_at), reason: opt(r.reason),
});

const APPROVAL_COLS = "id, run_id, tenant, requester, amount::float8 AS amount, status, tool, tool_description, summary, decided_by, decided_at, reason";

export class PostgresStore implements Store {
  constructor(private readonly db: Queryable) {}

  /** Creates the schema if needed. Run once at startup, before serving. */
  ensureSchema(): Effect.Effect<void, Unavailable> {
    return Effect.forEach(schemaStatements, (sql) => this.q(sql), { discard: true });
  }

  private q(sql: string, params: unknown[] = []): Effect.Effect<any[], Unavailable> { // eslint-disable-line @typescript-eslint/no-explicit-any
    return Effect.tryPromise({ try: async () => (await this.db.query(sql, params)).rows, catch: (cause) => new Unavailable({ cause }) });
  }

  listRuns = (tenant: string) => this.q("SELECT * FROM runs WHERE tenant = $1 ORDER BY started_at DESC", [tenant]).pipe(Effect.map((rows) => rows.map(runFrom)));
  getRun = (id: string) => this.q("SELECT * FROM runs WHERE id = $1", [id]).pipe(Effect.map((rows) => rows[0] ? runFrom(rows[0]) : undefined));
  upsertRun = (r: Run) => this.q(
    `INSERT INTO runs (id, tenant, agent_id, status, outcome, started_at, requester, summary) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
     ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status, outcome = EXCLUDED.outcome, summary = EXCLUDED.summary
     WHERE runs.tenant = EXCLUDED.tenant`, // a run id never moves between tenants
    [r.id, r.tenant, r.agentId, r.status, r.outcome ?? null, r.startedAt, r.requester, json(r.summary)],
  ).pipe(Effect.asVoid);

  listAudit = (runId: string) => this.q("SELECT run_id, ts, step, outcome FROM audit WHERE run_id = $1 ORDER BY seq", [runId]).pipe(
    Effect.map((rows) => rows.map((r): AuditEntry => ({ runId: r.run_id, ts: iso(r.ts), step: r.step, outcome: r.outcome }))));
  appendAudit = (e: AuditEntry) => this.q("INSERT INTO audit (run_id, ts, step, outcome) VALUES ($1,$2,$3,$4)", [e.runId, e.ts, e.step, e.outcome]).pipe(Effect.asVoid);

  listApprovals = (tenant: string, status?: Approval["status"]) =>
    this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE tenant = $1 AND ($2::text IS NULL OR status = $2) ORDER BY id`, [tenant, status ?? null])
      .pipe(Effect.map((rows) => rows.map(approvalFrom)));
  getApproval = (id: string) => this.q(`SELECT ${APPROVAL_COLS} FROM approvals WHERE id = $1`, [id]).pipe(Effect.map((rows) => rows[0] ? approvalFrom(rows[0]) : undefined));
  insertApprovalIfAbsent = (a: Approval) => this.q(
    `INSERT INTO approvals (id, run_id, tenant, requester, amount, status, tool, tool_description, summary, decided_by, decided_at, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12) ON CONFLICT (id) DO NOTHING RETURNING id`,
    [a.id, a.runId, a.tenant, a.requester, a.amount, a.status, a.tool ?? null, a.toolDescription ?? null, json(a.summary), a.decidedBy ?? null, a.decidedAt ?? null, a.reason ?? null],
  ).pipe(Effect.map((rows) => rows.length === 1));
  /** The compare-and-set is the WHERE clause: of two concurrent deciders exactly one gets a row back. */
  decideApproval = (d: Approval) => this.q(
    `UPDATE approvals SET status = $2, decided_by = $3, decided_at = $4, reason = $5 WHERE id = $1 AND status = 'pending' RETURNING id`,
    [d.id, d.status, d.decidedBy ?? null, d.decidedAt ?? null, d.reason ?? null],
  ).pipe(Effect.map((rows) => rows.length === 1));

  listAgents = (tenant: string) => this.q("SELECT doc FROM agents WHERE tenant = $1 ORDER BY id", [tenant]).pipe(Effect.map((rows) => rows.map((r): Agent => r.doc)));
  upsertAgent = (a: Agent) => this.q(
    "INSERT INTO agents (tenant, id, doc) VALUES ($1,$2,$3::jsonb) ON CONFLICT (tenant, id) DO UPDATE SET doc = EXCLUDED.doc", [a.tenant, a.id, json(a)],
  ).pipe(Effect.asVoid);

  // A missing row means "never configured": the safe default is separation of duties ON.
  getSettings = (tenant: string) => this.q("SELECT separation_of_duties FROM tenant_settings WHERE tenant = $1", [tenant]).pipe(
    Effect.map((rows): TenantSettings => ({ tenant, separationOfDuties: rows[0] ? rows[0].separation_of_duties : true })));
  putSettings = (s: TenantSettings) => this.q(
    "INSERT INTO tenant_settings (tenant, separation_of_duties) VALUES ($1,$2) ON CONFLICT (tenant) DO UPDATE SET separation_of_duties = EXCLUDED.separation_of_duties",
    [s.tenant, s.separationOfDuties],
  ).pipe(Effect.asVoid);
}
