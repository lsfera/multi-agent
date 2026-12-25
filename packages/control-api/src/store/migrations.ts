import { createHash } from "node:crypto"
import pg from "pg"

/**
 * What the adapter needs from a driver: queries, and a transaction (DDL is transactional in Postgres, so a migration is all-or-nothing).
 * `poolQueryable(pg.Pool)` adapts node-postgres.
 */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }> // eslint-disable-line @typescript-eslint/no-explicit-any
  transaction<T>(fn: (tx: { query: Queryable["query"] }) => Promise<T>): Promise<T>
  /**
   * A connection kept for as long as it is wanted (a session lock needs one). `release(true)` throws it away; `lost`
   * settles when it ends before that, as when Postgres starts again or another copy of it takes over.
   */
  lease(): Promise<{ query: Queryable["query"]; release(discard?: boolean): void; lost: Promise<void> }>
}

import { type Migration, migrations } from "./migration-list"
export { type Migration, migrations }

const checksum = (m: Migration) => createHash("sha256").update(JSON.stringify(m.statements)).digest("hex")

/** Arbitrary constant for pg_advisory_xact_lock: serializes concurrent starters (several API instances booting together). */
const LOCK_KEY = 7_262_015
const LOCK_TIMEOUT = "5s"

/**
 * Applies pending migrations in order, each in its own transaction under an advisory lock. Fails (and applies nothing further) if an
 * already-applied migration's checksum changed, or if the database is ahead of this code (a newer instance already migrated).
 * `newer: "leave"` takes such a database as it is: for going back to an earlier release, whose instances run on the later
 * schema as they do during a rolling update (`checkMigrated`). Returns the version the database is at.
 */
export async function migrate(
  db: Queryable,
  list: readonly Migration[] = migrations,
  newer: "refuse" | "leave" = "refuse"
): Promise<number> {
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
  const version = Number(rows[0]?.v ?? 0)
  if (version > sorted.length && newer === "refuse") {
    throw new Error("database schema is newer than this version of the API")
  }
  return version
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
  /**
   * A client of one's own. The pool listens for the end of idle connections only: without a listener here, one that ends
   * between two queries would end the process. The next query says what happened.
   */
  const own = async () => {
    const client = await pool.connect()
    const ignore = () => {}
    client.on("error", ignore)
    return {
      client,
      release: (discard?: boolean) => {
        client.off("error", ignore)
        client.release(discard)
      }
    }
  }
  return {
    query: (text, params) => pool.query(text, params as unknown[]),
    lease: async () => {
      const { client, release } = await own()
      let ended = () => {}
      const lost = new Promise<void>((resolve) => (ended = resolve))
      client.once("end", ended)
      return {
        query: (t, p) => client.query(t, p as unknown[]),
        lost,
        release: (discard) => {
          client.off("end", ended)
          release(discard)
        }
      }
    },
    transaction: async (fn) => {
      const { client, release } = await own()
      try {
        await client.query("BEGIN")
        const out = await fn({ query: (t, p) => client.query(t, p as unknown[]) })
        await client.query("COMMIT")
        return out
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined)
        throw e
      } finally {
        release()
      }
    }
  }
}
