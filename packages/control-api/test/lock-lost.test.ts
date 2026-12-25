import { Effect } from "effect"
import { expect, it } from "vitest"
import { poolQueryable } from "../src/store/migrations"
import { freshStore } from "./support/store"

// Postgres moves to another copy, or starts again: every connection to it ends, those that hold a lock too, and another
// instance may have the lock from then on.

/** Ends every connection to the database but the one that asks. */
const cut =
  "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()"
const seen = async (what: () => boolean) => {
  for (let i = 0; i < 100 && !what(); i++) await new Promise((r) => setTimeout(r, 20))
  return what()
}

it("work under a lock stops when its connection ends, before another instance does it", async () => {
  const { store, pool } = await freshStore()
  let steps = 0
  let begun = false
  const work = Effect.gen(function*() {
    begun = true
    for (; steps < 100; steps++) yield* Effect.sleep("20 millis")
  })
  const first = Effect.runPromiseExit(store.withLock("k", work))
  expect(await seen(() => begun && steps > 2)).toBe(true)
  await pool.query(cut)
  const exit = await first
  expect(exit._tag).toBe("Failure")
  expect(JSON.stringify(exit)).toContain("Unavailable")
  const then = steps
  expect(await Effect.runPromise(store.withLock("k", Effect.succeed("had")))).toBe("had")
  await new Promise((r) => setTimeout(r, 100))
  expect(steps).toBe(then)
})

it("a transaction whose connection ends between two statements fails, and only that", async () => {
  const { pool } = await freshStore()
  const db = poolQueryable(pool)
  const lost = db.transaction(async (tx) => {
    await tx.query("SELECT 1")
    await db.query(cut)
    await new Promise((r) => setTimeout(r, 100))
    await tx.query("SELECT 1")
  })
  await expect(lost).rejects.toThrow()
  expect((await db.query("SELECT 1 AS one")).rows).toEqual([{ one: 1 }])
})
