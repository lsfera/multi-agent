import { startPostgres } from "@agent-platform/testing"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"
import { migrate, type Migration, migrations, poolQueryable, type Queryable } from "../src/index"

const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})
/** An empty database of its own. */
const fresh = async (): Promise<Queryable> => {
  const pool = new pg.Pool({ connectionString: await postgres.database() })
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
