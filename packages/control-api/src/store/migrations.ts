import { createHash } from "node:crypto"
import pg from "pg"

/**
 * What the adapter needs from a driver: queries, and a transaction (DDL is transactional in Postgres, so a migration is all-or-nothing).
 * `poolQueryable(pg.Pool)` adapts node-postgres.
 */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }> // eslint-disable-line @typescript-eslint/no-explicit-any
  transaction<T>(fn: (tx: { query: Queryable["query"] }) => Promise<T>): Promise<T>
  /** A connection kept for as long as it is wanted (a session lock needs one). `release(true)` throws it away. */
  lease(): Promise<{ query: Queryable["query"]; release(discard?: boolean): void }>
}

export interface Migration {
  version: number
  name: string
  statements: readonly string[]
}

/**
 * Released migrations are never edited (a recorded checksum enforces it); add a new version instead.
 * Audit is append-only at the database level: a trigger rejects UPDATE, DELETE and TRUNCATE, so immutability does not rest on app code alone.
 * Amounts are numeric (exact); selects cast to float8 because the API type is `number` (fine for display and policy thresholds).
 */
export const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "initial schema",
    statements: [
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
      `CREATE TABLE IF NOT EXISTS tenant_settings (tenant text PRIMARY KEY, separation_of_duties boolean NOT NULL)`
    ]
  },
  {
    version: 2,
    name: "job admissions",
    statements: [
      `CREATE TABLE IF NOT EXISTS job_admissions (
         tenant text NOT NULL, job_id text NOT NULL, definition_hash text NOT NULL, agent_spec_hash text, grants jsonb NOT NULL,
         approved_by text NOT NULL, approved_at timestamptz NOT NULL, PRIMARY KEY (tenant, job_id))`
    ]
  },
  {
    version: 3,
    name: "approval waivers on job admissions",
    statements: [`ALTER TABLE job_admissions ADD COLUMN IF NOT EXISTS waived_tools jsonb NOT NULL DEFAULT '[]'::jsonb`]
  },
  {
    version: 4,
    name: "scoped secret bindings",
    statements: [
      `CREATE TABLE IF NOT EXISTS bindings (
         tenant text NOT NULL, level text NOT NULL, scope_id text NOT NULL, slot text NOT NULL, secret text NOT NULL,
         allow_override boolean NOT NULL, set_by text NOT NULL, set_at timestamptz NOT NULL,
         PRIMARY KEY (tenant, level, scope_id, slot))`,
      `ALTER TABLE job_admissions ADD COLUMN IF NOT EXISTS bindings_hash text`
    ]
  },
  {
    version: 5,
    name: "plugin grants",
    statements: [
      `CREATE TABLE IF NOT EXISTS plugin_grants (
         tenant text NOT NULL, server_id text NOT NULL, revision int NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, server_id))`
    ]
  },
  {
    version: 6,
    name: "api integrations",
    statements: [
      `CREATE TABLE IF NOT EXISTS api_integrations (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, id))`
    ]
  },
  {
    version: 7,
    name: "integrations on job admissions",
    statements: [`ALTER TABLE job_admissions ADD COLUMN IF NOT EXISTS integrations_hash text`]
  },
  {
    version: 8,
    name: "agents and jobs made in the console",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_definitions (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, id))`,
      `CREATE TABLE IF NOT EXISTS job_definitions (id text PRIMARY KEY, tenant text NOT NULL, doc jsonb NOT NULL)`
    ]
  },
  {
    version: 9,
    name: "immutable definition versions",
    statements: [
      `CREATE TABLE IF NOT EXISTS definition_versions (
         tenant text NOT NULL, kind text NOT NULL, hash text NOT NULL, name text NOT NULL, content jsonb NOT NULL,
         created_by text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (tenant, kind, hash))`,
      `CREATE INDEX IF NOT EXISTS definition_versions_name ON definition_versions (tenant, kind, name, created_at DESC)`,
      `CREATE OR REPLACE FUNCTION definition_version_is_immutable() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'definition versions are immutable'; END $$`,
      `DROP TRIGGER IF EXISTS definition_versions_no_change ON definition_versions`,
      `CREATE TRIGGER definition_versions_no_change BEFORE UPDATE OR DELETE ON definition_versions
         FOR EACH ROW EXECUTE FUNCTION definition_version_is_immutable()`,
      `DROP TRIGGER IF EXISTS definition_versions_no_truncate ON definition_versions`,
      `CREATE TRIGGER definition_versions_no_truncate BEFORE TRUNCATE ON definition_versions
         FOR EACH STATEMENT EXECUTE FUNCTION definition_version_is_immutable()`,
      `ALTER TABLE job_admissions ADD COLUMN IF NOT EXISTS integration_versions jsonb`
    ]
  },
  {
    version: 10,
    name: "releases on job admissions",
    // integrations_hash (version 7) is no longer read or written: the release covers it.
    statements: [`ALTER TABLE job_admissions ADD COLUMN IF NOT EXISTS release text`]
  },
  {
    version: 11,
    name: "run record",
    statements: [
      `CREATE TABLE IF NOT EXISTS run_events (
         seq bigserial PRIMARY KEY, id text NOT NULL UNIQUE, run_id text NOT NULL, ts timestamptz NOT NULL,
         doc text NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS run_events_run ON run_events (run_id, seq)`,
      `CREATE OR REPLACE FUNCTION run_events_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'the run record is append-only'; END $$`,
      `DROP TRIGGER IF EXISTS run_events_no_change ON run_events`,
      `CREATE TRIGGER run_events_no_change BEFORE UPDATE OR DELETE ON run_events
         FOR EACH ROW EXECUTE FUNCTION run_events_is_append_only()`,
      `DROP TRIGGER IF EXISTS run_events_no_truncate ON run_events`,
      `CREATE TRIGGER run_events_no_truncate BEFORE TRUNCATE ON run_events
         FOR EACH STATEMENT EXECUTE FUNCTION run_events_is_append_only()`
    ]
  },
  {
    version: 12,
    name: "approvals by run",
    statements: [`CREATE INDEX IF NOT EXISTS approvals_run ON approvals (run_id)`]
  },
  {
    version: 13,
    name: "trials and release tests",
    statements: [
      `ALTER TABLE runs ADD COLUMN IF NOT EXISTS trial boolean NOT NULL DEFAULT false`,
      `CREATE TABLE IF NOT EXISTS release_tests (
     run_id text PRIMARY KEY, tenant text NOT NULL, job_id text NOT NULL, release text NOT NULL,
     tested_by text NOT NULL, tested_at timestamptz NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS release_tests_job ON release_tests (tenant, job_id, tested_at DESC)`,
      `CREATE OR REPLACE FUNCTION release_tests_are_kept() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'release tests are append-only'; END $$`,
      `DROP TRIGGER IF EXISTS release_tests_no_change ON release_tests`,
      `CREATE TRIGGER release_tests_no_change BEFORE UPDATE OR DELETE ON release_tests FOR EACH ROW EXECUTE FUNCTION release_tests_are_kept()`,
      `DROP TRIGGER IF EXISTS release_tests_no_truncate ON release_tests`,
      `CREATE TRIGGER release_tests_no_truncate BEFORE TRUNCATE ON release_tests FOR EACH STATEMENT EXECUTE FUNCTION release_tests_are_kept()`
    ]
  },
  {
    version: 14,
    name: "agent tests and their runs",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_tests (
     tenant text NOT NULL, agent_id text NOT NULL, id text NOT NULL, version text NOT NULL,
     created_by text NOT NULL, created_at timestamptz NOT NULL, PRIMARY KEY (tenant, agent_id, id))`,
      `CREATE TABLE IF NOT EXISTS test_runs (
     run_id text PRIMARY KEY, tenant text NOT NULL, agent_id text NOT NULL, test_id text NOT NULL,
     test_version text NOT NULL, agent_version text NOT NULL, tested_by text NOT NULL, tested_at timestamptz NOT NULL)`,
      `CREATE INDEX IF NOT EXISTS test_runs_agent ON test_runs (tenant, agent_id, tested_at DESC)`,
      `CREATE OR REPLACE FUNCTION test_runs_are_kept() RETURNS trigger LANGUAGE plpgsql AS
     $$ BEGIN RAISE EXCEPTION 'test runs are append-only'; END $$`,
      `DROP TRIGGER IF EXISTS test_runs_no_change ON test_runs`,
      `CREATE TRIGGER test_runs_no_change BEFORE UPDATE OR DELETE ON test_runs FOR EACH ROW EXECUTE FUNCTION test_runs_are_kept()`,
      `DROP TRIGGER IF EXISTS test_runs_no_truncate ON test_runs`,
      `CREATE TRIGGER test_runs_no_truncate BEFORE TRUNCATE ON test_runs FOR EACH STATEMENT EXECUTE FUNCTION test_runs_are_kept()`
    ]
  },
  {
    version: 15,
    name: "a tenant's amount cap",
    statements: [
      // 1000 is DEFAULT_AMOUNT_CAP: the cap every tenant had before it was a setting, and it stays on.
      `ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS amount_cap bigint NOT NULL DEFAULT 1000
     CHECK (amount_cap BETWEEN 0 AND 9007199254740991)`,
      `ALTER TABLE tenant_settings ADD COLUMN IF NOT EXISTS amount_capped boolean NOT NULL DEFAULT true`
    ]
  },
  {
    version: 16,
    name: "the lead of a member's run",
    statements: [`ALTER TABLE runs ADD COLUMN IF NOT EXISTS parent text`]
  },
  {
    version: 17,
    name: "writes remembered for servers that cannot",
    statements: [
      `CREATE TABLE IF NOT EXISTS write_ledger (
     tenant text NOT NULL,
     key text NOT NULL,
     run_id text NOT NULL,
     tool text NOT NULL,
     result jsonb,
     claimed_at timestamptz NOT NULL DEFAULT now(),
     PRIMARY KEY (tenant, key))`
    ]
  },
  {
    version: 18,
    name: "skills made in the console",
    statements: [
      `CREATE TABLE IF NOT EXISTS skill_definitions (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, id))`
    ]
  },
  {
    version: 19,
    name: "decisions still to be told to their run",
    statements: [
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS to_deliver boolean NOT NULL DEFAULT false`,
      `CREATE INDEX IF NOT EXISTS approvals_to_deliver ON approvals (decided_at) WHERE to_deliver`,
      // One decided before this, whose run still waits, may never have been told.
      `UPDATE approvals a SET to_deliver = true FROM runs r
         WHERE r.id = a.run_id AND r.status = 'waiting_approval' AND a.status <> 'pending'`
    ]
  },
  {
    version: 20,
    name: "finding the runs still going",
    statements: [
      `CREATE INDEX IF NOT EXISTS runs_unended ON runs (started_at)
         WHERE status NOT IN ('succeeded', 'failed', 'cancelled')`
    ]
  },
  {
    version: 21,
    name: "paging the runs of a tenant",
    statements: [
      `CREATE INDEX IF NOT EXISTS runs_tenant_page ON runs (tenant, started_at DESC, (id COLLATE "C") DESC)`
    ]
  },
  {
    version: 22,
    name: "the outbox of domain events",
    statements: [
      `CREATE TABLE IF NOT EXISTS outbox (
         seq bigserial PRIMARY KEY, id text NOT NULL UNIQUE, tenant text NOT NULL, doc jsonb NOT NULL,
         created_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz, attempts integer NOT NULL DEFAULT 0,
         taken_by text[] NOT NULL DEFAULT '{}')`,
      `CREATE INDEX IF NOT EXISTS outbox_pending ON outbox (seq) WHERE delivered_at IS NULL`
    ]
  },
  {
    version: 23,
    name: "when an outbox event last failed",
    statements: [`ALTER TABLE outbox ADD COLUMN IF NOT EXISTS last_attempt_at timestamptz`]
  }
]

const checksum = (m: Migration) => createHash("sha256").update(JSON.stringify(m.statements)).digest("hex")

/** Arbitrary constant for pg_advisory_xact_lock: serializes concurrent starters (several API instances booting together). */
const LOCK_KEY = 7_262_015
const LOCK_TIMEOUT = "5s"

/**
 * Applies pending migrations in order, each in its own transaction under an advisory lock. Fails (and applies nothing further) if an
 * already-applied migration's checksum changed, or if the database is ahead of this code (a newer instance already migrated).
 */
export async function migrate(db: Queryable, list: readonly Migration[] = migrations): Promise<void> {
  const sorted = [...list].sort((a, b) => a.version - b.version)
  if (sorted.some((m, i) => m.version !== i + 1)) throw new Error("migration versions must be 1, 2, 3 ... without gaps")
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
  for (const m of sorted) {
    await db.transaction(async (tx) => {
      await tx.query("SELECT pg_advisory_xact_lock($1)", [LOCK_KEY])
      // A migration that cannot get its table lock fails and rolls back, rather than queueing every query behind it (Squawk's rule, .squawk.toml).
      await tx.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT}'`)
      const { rows } = await tx.query("SELECT checksum FROM schema_migrations WHERE version = $1", [m.version])
      if (rows[0]) {
        if (rows[0].checksum !== checksum(m)) {
          throw new Error(`migration ${m.version} (${m.name}) was edited after it was applied`)
        }
        return
      }
      for (const sql of m.statements) await tx.query(sql)
      await tx.query("INSERT INTO schema_migrations (version, name, checksum) VALUES ($1,$2,$3)", [
        m.version,
        m.name,
        checksum(m)
      ])
    })
  }
  const { rows } = await db.query("SELECT max(version) AS v FROM schema_migrations")
  if (rows[0] && Number(rows[0].v) > sorted.length) {
    throw new Error("database schema is newer than this version of the API")
  }
}

/**
 * Whether every migration of this code is recorded, unedited. A pure read: it changes nothing. A database that is
 * ahead of this code passes (during a rolling update the old instances run on the new schema, which only adds).
 * For an instance that does not migrate itself (`MIGRATE=off`, the migration having run once as its own job).
 */
export async function checkMigrated(db: Queryable, list: readonly Migration[] = migrations): Promise<void> {
  const { rows: found } = await db.query("SELECT to_regclass('schema_migrations') IS NOT NULL AS there")
  const recorded = found[0]?.there
    ? (await db.query("SELECT version, checksum FROM schema_migrations")).rows
    : []
  const sums = new Map<number, string>(
    recorded.map((r: { version: number; checksum: string }) => [Number(r.version), r.checksum])
  )
  const behind = list.filter((m) => !sums.has(m.version)).map((m) => m.version)
  if (behind.length > 0) {
    throw new Error(
      `the database is not migrated (missing ${
        behind.join(", ")
      }): run the migration once (MIGRATE=only) before starting this version`
    )
  }
  const edited = list.find((m) => sums.get(m.version) !== checksum(m))
  if (edited) throw new Error(`migration ${edited.version} (${edited.name}) was edited after it was applied`)
}

/**
 * The store's pool. Without a listener a lost idle connection (a database restart) would crash the process; it shows
 * up as a failed query on the next call instead, and the call after that opens a new connection.
 */
export function storePool(connectionString: string, max = 10): pg.Pool {
  const pool = new pg.Pool({ connectionString, max, connectionTimeoutMillis: 5_000 })
  pool.on("error", () => {})
  return pool
}

/** Adapts a node-postgres pool: one dedicated client per transaction. */
export function poolQueryable(pool: pg.Pool): Queryable {
  return {
    query: (text, params) => pool.query(text, params as unknown[]),
    lease: async () => {
      const client = await pool.connect()
      return { query: (t, p) => client.query(t, p as unknown[]), release: (discard) => client.release(discard) }
    },
    transaction: async (fn) => {
      const client = await pool.connect()
      try {
        await client.query("BEGIN")
        const out = await fn({ query: (t, p) => client.query(t, p as unknown[]) })
        await client.query("COMMIT")
        return out
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw e
      } finally {
        client.release()
      }
    }
  }
}
