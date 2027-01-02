// Which rows of the database are a tenant's, and which of them go with it to another installation. Every table is in one
// of the two lists, and a moved one names every column (`test/tenant-copy.test.ts` compares them with the schema), so a
// table or a column added later is decided on and not forgotten.

export interface MovedTable {
  readonly name: string
  /** Every column but a sequence's: the target gives its own numbers. */
  readonly columns: readonly string[]
  /** The tenant's rows `t`; `$1` is the tenant. */
  readonly own: string
  /** What is moved of a column when that is not the column as it stands. */
  readonly as?: Readonly<Record<string, string>>
  /** Rows of one run are read in the order they were written, so that is moved and compared too. */
  readonly inOrder?: true
  /**
   * What is on record: a tenant that comes back must bring what it left here, seen by these columns. Without it a row may
   * have changed or gone meanwhile (a job, a setting).
   */
  readonly record?: readonly string[]
}

const ofTenant = "t.tenant = $1"
const ofItsRuns = "t.run_id IN (SELECT id FROM runs WHERE tenant = $1)"

/** One row of a definition: its tenant, its id and the document. */
const documents = (name: string, id = "id"): MovedTable => ({
  name,
  columns: ["tenant", id, "doc"],
  own: ofTenant
})

const table = (
  name: string,
  columns: readonly string[],
  more: Partial<MovedTable> & { readonly kept?: true } = {}
): MovedTable => {
  const { kept, ...rest } = more
  return { name, columns, own: ofTenant, ...(kept ? { record: columns } : {}), ...rest }
}

const RUN = [
  "id",
  "tenant",
  "agent_id",
  "status",
  "outcome",
  "started_at",
  "requester",
  "summary",
  "trial",
  "parent",
  "job_id",
  "concurrent_runs",
  "asked_at"
]

/** In the order they are written; they are erased the other way round, as whose a run's rows are is known by the run. */
export const MOVED: readonly MovedTable[] = [
  // What is counted of a run may have been counted since (`countRun`), and is worked out of its record in any case.
  table("runs", [...RUN, "ended_at", "counted"], { record: RUN.filter((c) => c !== "job_id") }),
  table("run_usage", ["run_id", "provider", "model", "calls", "input_tokens", "output_tokens"], { own: ofItsRuns }),
  table("run_events", ["id", "run_id", "ts", "doc"], { own: ofItsRuns, inOrder: true, kept: true }),
  table("audit", ["run_id", "ts", "step", "outcome", "tenant"], {
    own: `(${ofTenant} OR ${ofItsRuns})`,
    inOrder: true,
    kept: true
  }),
  table("approvals", [
    "id",
    "run_id",
    "tenant",
    "requester",
    "amount",
    "status",
    "tool",
    "tool_description",
    "summary",
    "decided_by",
    "decided_at",
    "reason",
    "to_deliver",
    "asked_at",
    "wait_ms",
    "told_at"
  ], { record: ["id"] }), // one of a run that has ended may still be decided
  table("release_tests", ["run_id", "tenant", "job_id", "release", "tested_by", "tested_at"], { kept: true }),
  table("test_runs", [
    "run_id",
    "tenant",
    "agent_id",
    "test_id",
    "test_version",
    "agent_version",
    "tested_by",
    "tested_at"
  ], { kept: true }),
  table("tenant_settings", ["tenant", "separation_of_duties", "amount_cap", "amount_capped"]),
  table("job_admissions", [
    "tenant",
    "job_id",
    "definition_hash",
    "agent_spec_hash",
    "grants",
    "approved_by",
    "approved_at",
    "waived_tools",
    "bindings_hash",
    "integrations_hash",
    "integration_versions",
    "release"
  ]),
  table("bindings", ["tenant", "level", "scope_id", "slot", "secret", "allow_override", "set_by", "set_at"]),
  table("plugin_grants", ["tenant", "server_id", "revision", "doc"], {
    // One being removed is not taken along. An installed server is installed anew: how far that got here says nothing there.
    own: `${ofTenant} AND t.doc->>'desired' = 'installed'`,
    as: {
      doc: `CASE WHEN t.doc->'hosted' = 'true' THEN t.doc
        ELSE (t.doc - 'detail' - 'healthy' - 'url') || '{"phase": "pending", "steps": []}' END`
    }
  }),
  documents("api_integrations"),
  documents("skill_definitions"),
  documents("peer_definitions"),
  documents("agent_definitions"),
  documents("job_definitions"),
  documents("pack_installs", "pack_id"),
  documents("pack_uploads"),
  table("agent_tests", ["tenant", "agent_id", "id", "version", "created_by", "created_at"]),
  table("write_ledger", ["tenant", "key", "run_id", "tool", "result", "claimed_at"]),
  // Last: the tenant's workers write here too, and wait for as long as an import has rows of theirs in hand.
  table("definition_versions", ["tenant", "kind", "hash", "name", "content", "created_by", "created_at"], {
    kept: true
  })
]

/** The tenant's too, but only this installation's business: not moved, and erased with the rest. */
export const LEFT: Readonly<Record<string, string>> = {
  agents: "what this installation's workers registered; those of the other register there",
  tool_hosts: "what the machines of this installation have of its tool servers",
  outbox: "what was still to be told to whom; a tenant that moves has nothing left to tell"
}

/** Nobody's, or the platform's. */
export const PLATFORM: Readonly<Record<string, string>> = {
  schema_migrations: "the database's own",
  tenant_moves: "where each tenant stands here",
  tenant_erasures: "what was erased here",
  platform_secrets: "secrets are named, not a tenant's; the target is given its own",
  platform_config: "scopes.json and the jobs of git, where they are kept in the database"
}

/**
 * The tenant's rows of a table, each as the text of one JSON object. Read under UTC (`copying`, tenant-copy.ts): in
 * another time zone the same moment is another text.
 */
export const rowsOf = (t: MovedTable): string => {
  const columns = t.columns.map((c) => `${t.as?.[c] ?? `t.${c}`} AS ${c}`)
  if (t.inOrder) columns.push("row_number() OVER (PARTITION BY t.run_id ORDER BY t.seq) AS nth")
  return `SELECT row_to_json(x)::text AS row FROM (SELECT ${columns.join(", ")} FROM ${t.name} t WHERE ${t.own}) x${
    t.inOrder ? " ORDER BY x.run_id COLLATE \"C\", x.nth" : ""
  }`
}

/** A hash of each row by the columns that must come back (`record`). */
export const recordHashesOf = (
  t: MovedTable
): string => `SELECT sha256(convert_to(row_to_json(x)::text, 'UTF8')) AS hash FROM (
    SELECT ${(t.record ?? []).map((c) => `t.${c}`).join(", ")} FROM ${t.name} t WHERE ${t.own}) x`

/** Writes rows of this table, given as one JSON array (`$1`), in its order. */
export const insertInto = (
  t: MovedTable
): string => `INSERT INTO ${t.name} (${t.columns.join(", ")}) SELECT ${t.columns.join(", ")}
    FROM json_populate_recordset(NULL::${t.name}, $1::json)`
