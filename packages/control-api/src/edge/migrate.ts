import { Config, Effect, Redacted } from "effect"
import { poolQueryable, storePool } from "../store/migrations"
import { PostgresStore } from "../store/postgres"

/**
 * The migration job (`MIGRATE=only`): applies the pending migrations under their advisory lock and ends. It needs the
 * database and nothing else, so a deployment runs it once per release (a Helm hook, an init Job) and starts its API
 * instances with `MIGRATE=off`, which only check. A database that a later release has changed is left as it is, so that a
 * deployment can go back.
 */
export const migrateOnly = Effect.gen(function*() {
  const url = yield* Config.Redacted("DATABASE_URL")
  const pool = yield* Effect.acquireRelease(
    Effect.sync(() => storePool(Redacted.value(url), 2)),
    (p) => Effect.promise(() => p.end().catch(() => {}))
  )
  const { database, release } = yield* new PostgresStore(poolQueryable(pool)).migrateOnce()
  yield* database > release
    ? Effect.logWarning(
      `the database is at version ${database}, of a later release than this one (${release}): left as it is`
    )
    : Effect.logInfo(`migrations applied: the database is at version ${database}`)
}).pipe(Effect.scoped)
