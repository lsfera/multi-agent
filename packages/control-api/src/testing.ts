import { Effect } from "effect"
import pg from "pg"
import { poolQueryable } from "./store/migrations"
import { PostgresStore } from "./store/postgres"
export { readGrants } from "./service/grants"

// What a test needs to run the API's store on a real Postgres: a database of its own on a server the test started,
// migrated as at start. Tests use this and never the memory store, which is the dev default and nothing else.

/** A new empty database on the server `adminUrl` names, and its connection string. */
export const createDatabase = async (adminUrl: string): Promise<string> => {
  const admin = new pg.Client({ connectionString: adminUrl })
  await admin.connect()
  try {
    const name = `t_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`
    await admin.query(`CREATE DATABASE ${name}`)
    const url = new URL(adminUrl)
    url.pathname = `/${name}`
    return url.toString()
  } finally {
    await admin.end()
  }
}

/** A migrated store on its own database. Close it when the test file ends: a server has a limited number of connections. */
export const openStore = async (adminUrl: string, poolSize = 5) => {
  // A lock holds a connection while the work inside it needs another.
  if (poolSize < 2) throw new Error("a store's pool needs at least 2 connections")
  const url = await createDatabase(adminUrl)
  const pool = new pg.Pool({ connectionString: url, max: poolSize })
  // A server that stops at teardown ends connections under the pool: that is not a failure of a test.
  pool.on("error", () => {})
  const store = new PostgresStore(poolQueryable(pool), Math.max(1, Math.floor(poolSize / 2)))
  await Effect.runPromise(store.ensureSchema())
  return { store, pool, url, close: () => pool.end().catch(() => {}) }
}
