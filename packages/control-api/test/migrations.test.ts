import { startPostgres } from "@agent-platform/testing"
import pg from "pg"
import { afterAll, describe, expect, it, vi } from "vitest"
import { checkMigrated, migrate, type Migration, migrations, poolQueryable, type Queryable, storePool } from "../src"

const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})
/** An empty database of its own. */
const fresh = async (): Promise<Queryable> => {
  const pool = new pg.Pool({ connectionString: await postgres.database() })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  pools.push(pool)
  return poolQueryable(pool)
}

const applied = async (db: Queryable) =>
  (await db.query("SELECT version FROM schema_migrations ORDER BY version")).rows.map((r: any) => r.version) // eslint-disable-line @typescript-eslint/no-explicit-any
const next = migrations.length + 1
const v2: Migration = { version: next, name: "add note", statements: ["ALTER TABLE runs ADD COLUMN note text"] }

describe("migrations", () => {
  it("applies the released migrations once and is a no-op the second time", async () => {
    const db = await fresh()
    await migrate(db)
    await migrate(db)
    expect(await applied(db)).toEqual(migrations.map((m) => m.version))
  })

  it("applies only the new migration when one is added", async () => {
    const db = await fresh()
    await migrate(db)
    await migrate(db, [...migrations, v2])
    expect(await applied(db)).toEqual([...migrations.map((m) => m.version), next])
    await db.query("SELECT note FROM runs") // the column exists
  })

  it("rolls a failing migration back completely and records nothing", async () => {
    const db = await fresh()
    await migrate(db)
    const bad: Migration = {
      version: next,
      name: "bad",
      statements: ["ALTER TABLE runs ADD COLUMN half_done text", "SELECT * FROM does_not_exist"]
    }
    await expect(migrate(db, [...migrations, bad])).rejects.toThrow()
    expect(await applied(db)).toEqual(migrations.map((m) => m.version))
    await expect(db.query("SELECT half_done FROM runs")).rejects.toThrow() // the first statement was rolled back too
    await migrate(db, [...migrations, v2]) // and a corrected migration then applies
    expect(await applied(db)).toEqual([...migrations.map((m) => m.version), next])
  })

  it("refuses an edited released migration", async () => {
    const db = await fresh()
    await migrate(db, [...migrations, v2])
    await expect(migrate(db, [...migrations, { ...v2, statements: ["ALTER TABLE runs ADD COLUMN other text"] }]))
      .rejects.toThrow(/edited after it was applied/)
  })

  it("refuses to run against a database that is newer than the code", async () => {
    const db = await fresh()
    await migrate(db, [...migrations, v2])
    await expect(migrate(db)).rejects.toThrow(/newer than this version/)
  })

  it("gives up on a table lock it cannot get, and records nothing", async () => {
    const db = await fresh()
    await migrate(db)
    const holder = await db.lease()
    await holder.query("BEGIN")
    await holder.query("LOCK TABLE runs IN ACCESS EXCLUSIVE MODE")
    const started = Date.now()
    await expect(migrate(db, [...migrations, v2])).rejects.toThrow(/lock timeout/)
    expect(Date.now() - started).toBeLessThan(15_000) // not queued behind the lock for good
    await holder.query("ROLLBACK")
    holder.release()
    expect(await applied(db)).toEqual(migrations.map((m) => m.version))
  }, 30_000)

  it("rejects gaps in versions", async () => {
    await expect(migrate(await fresh(), [{ version: next + 5, name: "x", statements: [] }])).rejects.toThrow(
      /without gaps/
    )
  })

  it("adopts a database created by the earlier unversioned schema", async () => {
    const db = await fresh()
    await migrate(db)
    await db.query("DROP TABLE schema_migrations") // same tables as before the tool existed, no bookkeeping
    await migrate(db)
    expect(await applied(db)).toEqual(migrations.map((m) => m.version))
  })
})

describe("checking without migrating", () => {
  it("fails on an empty database and on one behind the code, and changes nothing", async () => {
    const db = await fresh()
    await expect(checkMigrated(db)).rejects.toThrow(/not migrated/)
    const tables = async () =>
      (await db.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n
    expect(await tables()).toBe(0) // it did not create even its bookkeeping table
    await migrate(db, migrations.slice(0, -1))
    await expect(checkMigrated(db)).rejects.toThrow(new RegExp(`missing ${migrations.length}\\b`))
  })

  it("passes on a migrated database, and on one that is ahead (a rolling update runs old code on the new schema)", async () => {
    const db = await fresh()
    await migrate(db)
    await checkMigrated(db)
    await migrate(db, [...migrations, v2])
    await checkMigrated(db)
  })

  it("refuses an edited released migration", async () => {
    const db = await fresh()
    await migrate(db)
    await expect(
      checkMigrated(db, migrations.map((m, i) => i === 0 ? { ...m, statements: [...m.statements, "SELECT 1"] } : m))
    )
      .rejects.toThrow(/edited after it was applied/)
  })
})

describe("the store's pool", () => {
  it("survives the server ending an idle connection, and opens another for the next query", async () => {
    const url = await postgres.database()
    const pool = storePool(url)
    pools.push(pool)
    const pidOf = async () => (await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid as number
    const before = await pidOf() // its connection is idle in the pool now
    const admin = new pg.Client({ connectionString: url })
    await admin.connect()
    await admin.query("SELECT pg_terminate_backend($1)", [before])
    await admin.end()
    await vi.waitFor(() => expect(pool.totalCount).toBe(0)) // the pool saw it go; without a listener this throws
    expect(await pidOf()).not.toBe(before)
  })
})
