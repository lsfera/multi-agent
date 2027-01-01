// The released migrations and nothing else (no imports), so the migration lint reads them without installing packages.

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
  },
  {
    version: 24,
    name: "agent packs: what a tenant installed and uploaded",
    statements: [
      `CREATE TABLE IF NOT EXISTS pack_installs (tenant text NOT NULL, pack_id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, pack_id))`,
      `CREATE TABLE IF NOT EXISTS pack_uploads (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, id))`
    ]
  },
  {
    version: 25,
    name: "limits on the runs at work",
    statements: [
      // Which job a run is of (its id says so), the limit it is held to, and when it asked for its turn.
      `ALTER TABLE runs ADD COLUMN IF NOT EXISTS job_id text, ADD COLUMN IF NOT EXISTS concurrent_runs bigint,
         ADD COLUMN IF NOT EXISTS asked_at timestamptz`,
      // Counted at each run's start where there is a limit, under a lock: about 1 ms instead of 80 with 300,000 runs on
      // record. The runner's transaction rules out CONCURRENTLY; it holds only the runs still going, and took 0.1 s to
      // make over those 300,000.
      `-- squawk-ignore require-concurrent-index-creation
       CREATE INDEX IF NOT EXISTS runs_unended_tenant ON runs (tenant, status, started_at)
         WHERE status NOT IN ('succeeded', 'failed', 'cancelled')`
    ]
  },
  {
    version: 26,
    name: "several workers of one tenant",
    statements: [
      // Since when a worker serves the version on record, which one, and since when only another version is announced.
      `ALTER TABLE agents ADD COLUMN IF NOT EXISTS served_since timestamptz,
         ADD COLUMN IF NOT EXISTS served_by text,
         ADD COLUMN IF NOT EXISTS contested_at timestamptz`
    ]
  },
  {
    version: 27,
    name: "moving a tenant to another installation",
    statements: [
      // A tenant that is being moved, or has been (domain/moves.ts). One without a row is at work.
      `CREATE TABLE IF NOT EXISTS tenant_moves (tenant text PRIMARY KEY, state text NOT NULL
         CHECK (state IN ('paused', 'arriving', 'opening', 'moved')), doc jsonb NOT NULL)`,
      // What was deleted of a tenant that has moved: how many rows of each table, and their hash. Never what was in them.
      `CREATE TABLE IF NOT EXISTS tenant_erasures (seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         tenant text NOT NULL, erased_at timestamptz NOT NULL DEFAULT now(), doc jsonb NOT NULL)`,
      `CREATE OR REPLACE FUNCTION tenant_erasures_are_kept() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN RAISE EXCEPTION 'erasures are append-only'; END $$`,
      `DROP TRIGGER IF EXISTS tenant_erasures_no_change ON tenant_erasures`,
      `CREATE TRIGGER tenant_erasures_no_change BEFORE UPDATE OR DELETE ON tenant_erasures
         FOR EACH ROW EXECUTE FUNCTION tenant_erasures_are_kept()`,
      `DROP TRIGGER IF EXISTS tenant_erasures_no_truncate ON tenant_erasures`,
      `CREATE TRIGGER tenant_erasures_no_truncate BEFORE TRUNCATE ON tenant_erasures
         FOR EACH STATEMENT EXECUTE FUNCTION tenant_erasures_are_kept()`,
      // An entry about no run said whose it was only in its words. Those written before this stay without a tenant.
      `ALTER TABLE audit ADD COLUMN IF NOT EXISTS tenant text`,
      // The one exception to append-only: the rows of a tenant that does not work here, in a transaction that names it.
      `CREATE OR REPLACE FUNCTION may_erase(owner text) RETURNS boolean LANGUAGE sql STABLE AS
         $$ SELECT coalesce(owner = current_setting('platform.erase', true), false) AND EXISTS (
              SELECT 1 FROM tenant_moves WHERE tenant = owner AND state IN ('arriving', 'moved')) $$`,
      `CREATE OR REPLACE FUNCTION audit_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN
           IF TG_OP = 'DELETE' THEN
             IF may_erase(coalesce(OLD.tenant, (SELECT tenant FROM runs WHERE id = OLD.run_id))) THEN RETURN OLD; END IF;
           END IF;
           RAISE EXCEPTION 'audit is append-only';
         END $$`,
      `CREATE OR REPLACE FUNCTION run_events_is_append_only() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN
           IF TG_OP = 'DELETE' THEN
             IF may_erase((SELECT tenant FROM runs WHERE id = OLD.run_id)) THEN RETURN OLD; END IF;
           END IF;
           RAISE EXCEPTION 'the run record is append-only';
         END $$`,
      ...[
        ["definition_version_is_immutable", "definition versions are immutable"],
        ["release_tests_are_kept", "release tests are append-only"],
        ["test_runs_are_kept", "test runs are append-only"]
      ].map(([name, words]) => `CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS
         $$ BEGIN
           IF TG_OP = 'DELETE' THEN
             IF may_erase(OLD.tenant) THEN RETURN OLD; END IF;
           END IF;
           RAISE EXCEPTION '${words}';
         END $$`)
    ]
  },
  {
    version: 28,
    name: "tool servers on every worker machine",
    statements: [
      // What each machine has of a tenant's tool servers, as its installer says it (domain/installs.ts). A grant is the
      // administrator's decision only, from here on.
      `CREATE TABLE IF NOT EXISTS tool_hosts (tenant text NOT NULL, host text NOT NULL, heard_at timestamptz NOT NULL,
         servers jsonb NOT NULL, PRIMARY KEY (tenant, host))`
    ]
  },
  {
    version: 29,
    name: "what the dashboards count",
    statements: [
      // When a run ended, and whether its record has been added up (domain/sums.ts): of the runs before this neither, so
      // they are counted from their records, as those are that an API of the version before ends during an upgrade.
      `ALTER TABLE runs ADD COLUMN IF NOT EXISTS ended_at timestamptz,
         ADD COLUMN IF NOT EXISTS counted boolean NOT NULL DEFAULT false`,
      // The runner's transaction rules out CONCURRENTLY. Over 600,000 runs both indexes took a tenth of a second.
      `-- squawk-ignore require-concurrent-index-creation
       CREATE INDEX IF NOT EXISTS runs_uncounted ON runs (started_at) WHERE NOT counted`,
      // The default comes in a step of its own: the approvals of before were not asked for now.
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS asked_at timestamptz`,
      `-- squawk-ignore prefer-robust-stmts
       ALTER TABLE approvals ALTER COLUMN asked_at SET DEFAULT now()`,
      `-- squawk-ignore require-concurrent-index-creation
       CREATE INDEX IF NOT EXISTS approvals_asked ON approvals (tenant, asked_at)`,
      `CREATE TABLE IF NOT EXISTS run_usage (run_id text NOT NULL, provider text NOT NULL, model text NOT NULL,
         calls bigint NOT NULL, input_tokens bigint NOT NULL, output_tokens bigint NOT NULL,
         PRIMARY KEY (run_id, provider, model))`
    ]
  },
  {
    version: 30,
    name: "how long an approval can wait",
    statements: [
      // From when it was asked. None for the approvals of before, and for those that a worker of before asks for.
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS wait_ms bigint`
    ]
  },
  {
    version: 31,
    name: "which approvals a channel was told of",
    statements: [
      `ALTER TABLE approvals ADD COLUMN IF NOT EXISTS told_at timestamptz`,
      // The runner's transaction rules out CONCURRENTLY, and only what waits for an answer is in it.
      `-- squawk-ignore require-concurrent-index-creation
       CREATE INDEX IF NOT EXISTS approvals_untold ON approvals (tenant) WHERE status = 'pending' AND told_at IS NULL`
    ]
  },
  {
    version: 32,
    name: "a caller's A2A tasks, by when their status changed",
    statements: [
      // The runner's transaction rules out CONCURRENTLY, and only runs that another agent asked for are in it.
      `-- squawk-ignore require-concurrent-index-creation
       CREATE INDEX IF NOT EXISTS runs_a2a_tasks ON runs (tenant, requester,
         (date_trunc('milliseconds', coalesce(ended_at, started_at) AT TIME ZONE 'UTC')) DESC, id COLLATE "C" DESC)
         WHERE requester LIKE 'a2a:%'`
    ]
  },
  {
    version: 33,
    name: "agents elsewhere added in the console",
    statements: [
      `CREATE TABLE IF NOT EXISTS peer_definitions (tenant text NOT NULL, id text NOT NULL, doc jsonb NOT NULL,
         PRIMARY KEY (tenant, id))`
    ]
  }
]
