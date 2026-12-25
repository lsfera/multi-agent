import { startPostgres } from "@agent-platform/testing"
import { Effect, Redacted } from "effect"
import { randomBytes } from "node:crypto"
import pg from "pg"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import {
  configProvider,
  ensureTables,
  grantReader,
  listSecrets,
  postgresConfig,
  postgresSecrets,
  putDocument,
  putSecret,
  rekeySecrets,
  removeSecret,
  secretsProvider
} from "../src"
import { contract } from "./contract"

const run = Effect.runPromise
const failure = <A, E>(e: Effect.Effect<A, E>) => run(Effect.flip(e))
const key = randomBytes(32)
const postgres = await startPostgres()
const pools: pg.Pool[] = []
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()))
  await postgres.stop()
})
/** An empty database of its own, over one connection so that `SET ROLE` holds for what follows. */
const fresh = async () => {
  const pool = new pg.Pool({ connectionString: await postgres.database(), max: 1 })
  // pool.end() returns before its connections have closed, so the server stopping at teardown ends them.
  pool.on("error", () => {})
  pools.push(pool)
  return pool
}
const db = await fresh()
const store = postgresSecrets(db, key)
const values = async (name: string) => (await run(store.get(name))).map(Redacted.value)

beforeAll(async () => {
  await run(ensureTables(db))
  await run(ensureTables(db))
})

describe("postgres secrets", () => {
  it("returns current then next, and only ciphertext is stored", async () => {
    await run(putSecret(db, key, "hook", "new-value", "next"))
    await run(putSecret(db, key, "hook", "old-value"))
    expect(await values("hook")).toEqual(["old-value", "new-value"])
    expect(await values("other")).toEqual([])
    const { rows } = await db.query<{ sealed: Uint8Array }>("SELECT sealed FROM platform_secrets")
    expect(rows.map((r) => Buffer.from(r.sealed).toString("latin1")).join()).not.toMatch(/value/)
    expect(JSON.stringify(await run(listSecrets(db)))).not.toMatch(/value|sealed/)
    await run(removeSecret(db, "hook", "next"))
    expect(await values("hook")).toEqual(["old-value"])
  })

  it("fails on a wrong key or a value moved to another name", async () => {
    await run(putSecret(db, key, "mine", "s3cret"))
    expect(await failure(postgresSecrets(db, randomBytes(32)).get("mine"))).toMatchObject({ reason: "unreadable" })
    await db.query(
      "INSERT INTO platform_secrets (name, slot, sealed) SELECT 'theirs', slot, sealed FROM platform_secrets WHERE name = 'mine'"
    )
    expect(await failure(store.get("theirs"))).toMatchObject({ reason: "unreadable" })
  })

  it("refuses bad names and empty values", async () => {
    expect((await failure(putSecret(db, key, "a/b", "x"))).message).toMatch(/not a secret name/)
    expect((await failure(putSecret(db, key, "ok", ""))).message).toMatch(/empty/)
  })
})

describe("changing the key", () => {
  it("readers take both keys until every value is on the new one", async () => {
    const own = await fresh()
    const next = randomBytes(32)
    await run(ensureTables(own))
    await run(putSecret(own, key, "a", "one"))
    await run(putSecret(own, next, "b", "two"))
    const both = postgresSecrets(own, next, key)
    const read = async (s: typeof both, n: string) => (await run(s.get(n))).map(Redacted.value)
    expect([await read(both, "a"), await read(both, "b")]).toEqual([["one"], ["two"]])
    expect(await run(rekeySecrets(own, next, key))).toBe(1)
    expect(await run(rekeySecrets(own, next, key))).toBe(0)
    expect(await read(postgresSecrets(own, next), "a")).toEqual(["one"])
  })

  it("stops at a value neither key opens", async () => {
    const own = await fresh()
    await run(ensureTables(own))
    await run(putSecret(own, randomBytes(32), "a", "one"))
    expect((await failure(rekeySecrets(own, randomBytes(32), key))).message).toMatch(/neither key/)
  })
})

describe("reader role", () => {
  it("can read and cannot write", async () => {
    const own = await fresh()
    await run(ensureTables(own))
    await run(putSecret(own, key, "a", "one"))
    await own.query("CREATE ROLE reader")
    await run(grantReader(own, "reader", "platform_secrets"))
    await own.query("SET ROLE reader")
    expect((await run(postgresSecrets(own, key).get("a"))).map(Redacted.value)).toEqual(["one"])
    expect((await failure(putSecret(own, key, "a", "two"))).message).toMatch(/permission denied/)
  })

  it("refuses a role name that is not one", async () => {
    expect((await failure(grantReader(db, `x"; DROP TABLE platform_config; --`, "platform_config"))).message)
      .toMatch(/not a role name/)
  })
})

describe("postgres config", () => {
  it("meets the provider contract", async () => {
    await run(putDocument(db, "scopes.json", `{"a":0}`))
    await run(putDocument(db, "scopes.json", `{"a":1}`))
    await run(putDocument(db, "jobs/b.job.json", "{}"))
    await run(putDocument(db, "jobs/a.job.json", "{}"))
    await run(putDocument(db, "tenants/acme/jobs/c.job.json", "{}"))
    await contract(postgresConfig(db))
  })

  it("refuses a document that is not JSON or has a bad name", async () => {
    expect((await failure(putDocument(db, "scopes.json", "{"))).message).toMatch(/not JSON/)
    expect((await failure(putDocument(db, "../x", "{}"))).message).toMatch(/document name/)
    expect((await failure(putDocument(db, "tenants/../x", "{}"))).message).toMatch(/document name/)
  })
})

describe("postgres providers", () => {
  const unreachable = { DATABASE_URL: "postgres://u:p@127.0.0.1:1/none", SECRETS_KEY: key.toString("base64") }
  const nowhere = { documents: {}, folders: {} }

  it("need a database and a key of the right size", async () => {
    expect(
      (await failure(secretsProvider({ SECRETS_PROVIDER: "postgres", ...unreachable, SECRETS_KEY: "c2hvcnQ=" })))
        .message
    ).toMatch(/SECRETS_KEY/)
    expect((await failure(configProvider(nowhere, { CONFIG_PROVIDER: "postgres" }))).message).toMatch(/DATABASE_URL/)
  })

  it("fail, rather than look empty, when the database cannot be reached", async () => {
    const secrets = await run(secretsProvider({ SECRETS_PROVIDER: "postgres", ...unreachable }))
    expect(await failure(secrets.get("x"))).toMatchObject({ reason: "unreadable" })
    const config = await run(configProvider(nowhere, { CONFIG_PROVIDER: "postgres", ...unreachable }))
    expect(await failure(config.list("jobs"))).toMatchObject({ reason: "unreadable" })
  })
})
