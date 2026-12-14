import { Data, Effect, Option, Redacted } from "effect"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { isSecretName, SecretsError, type SecretStore } from "./secrets"
import { type ConfigSource, ConfigSourceError } from "./source"

// Secrets and configuration documents in PostgreSQL. Secret values are encrypted here (AES-256-GCM), so the database,
// its backups and its logs only ever hold ciphertext. Readers need SELECT only; the command in main.ts writes.

export interface Queryable {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>
}

export type Slot = "current" | "next"

export class AdminError extends Data.TaggedError("AdminError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const TABLES = [
  `CREATE TABLE IF NOT EXISTS platform_secrets (
     name text NOT NULL, slot text NOT NULL CHECK (slot IN ('current', 'next')), sealed bytea NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(), updated_by text NOT NULL DEFAULT current_user,
     PRIMARY KEY (name, slot))`,
  `CREATE TABLE IF NOT EXISTS platform_config (
     name text PRIMARY KEY, body text NOT NULL,
     updated_at timestamptz NOT NULL DEFAULT now(), updated_by text NOT NULL DEFAULT current_user)`
]

const IV = 12
const TAG = 16
/** Binds a ciphertext to its row, so one secret's value cannot be moved under another name. */
const context = (name: string, slot: Slot) => Buffer.from(`${name}\0${slot}`)

const seal = (key: Buffer, name: string, slot: Slot, value: string) => {
  const iv = randomBytes(IV)
  const cipher = createCipheriv("aes-256-gcm", key, iv).setAAD(context(name, slot))
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body])
}

const open = (key: Buffer, name: string, slot: Slot, sealed: Buffer) => {
  const cipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV), { authTagLength: TAG })
    .setAAD(context(name, slot))
    .setAuthTag(sealed.subarray(IV, IV + TAG))
  return Buffer.concat([cipher.update(sealed.subarray(IV + TAG)), cipher.final()]).toString("utf8")
}

/** Tries each key; throws the last failure when none opens the value. */
const openWith = (keys: readonly Buffer[], name: string, slot: Slot, sealed: Buffer): string => {
  const [key, ...rest] = keys
  if (!key) throw new Error("no key to open the value with")
  try {
    return open(key, name, slot, sealed)
  } catch (e) {
    if (rest.length === 0) throw e
    return openWith(rest, name, slot, sealed)
  }
}

/** `previous` are keys a value may still be sealed with while the key is being changed. */
export const postgresSecrets = (db: Queryable, key: Buffer, ...previous: readonly Buffer[]): SecretStore => ({
  get: (name) => {
    if (!isSecretName(name)) return Effect.fail(new SecretsError({ name_: name, reason: "invalid_name" }))
    return Effect.tryPromise({
      try: async () => {
        const { rows } = await db.query("SELECT slot, sealed FROM platform_secrets WHERE name = $1 ORDER BY slot", [
          name
        ])
        // A wrong key or an altered row throws: that is a fault, not "not configured".
        return (rows as { slot: Slot; sealed: Uint8Array }[]).map((r) =>
          Redacted.make(openWith([key, ...previous], name, r.slot, Buffer.from(r.sealed)))
        )
      },
      catch: () => new SecretsError({ name_: name, reason: "unreadable" })
    })
  }
})

export const postgresConfig = (db: Queryable): ConfigSource => {
  const rows = <A>(document: string, sql: string, params: unknown[]) =>
    Effect.tryPromise({
      try: async () => (await db.query(sql, params)).rows as A[],
      catch: () => new ConfigSourceError({ document, reason: "unreadable" })
    })
  return {
    read: (name) =>
      rows<{ body: string }>(name, "SELECT body FROM platform_config WHERE name = $1", [name]).pipe(
        Effect.map(([row]) => row ? Option.some(row.body) : Option.none())
      ),
    list: (folder) =>
      rows<{ name: string }>(folder, "SELECT name FROM platform_config WHERE starts_with(name, $1)", [`${folder}/`])
        .pipe(
          Effect.map((found) =>
            found.map((r) => r.name.slice(folder.length + 1)).filter((n) => !n.includes("/")).sort()
          )
        )
  }
}

const exec = (db: Queryable, sql: string, params: unknown[] = []) =>
  Effect.tryPromise({
    try: async () => (await db.query(sql, params)).rows,
    catch: (e) => new AdminError({ reason: e instanceof Error ? e.message : String(e) })
  })

export const ensureTables = (db: Queryable) => Effect.forEach(TABLES, (sql) => exec(db, sql), { discard: true })

const secretName = (name: string) =>
  isSecretName(name) ? Effect.void : Effect.fail(new AdminError({ reason: `not a secret name: ${name}` }))

export const putSecret = (db: Queryable, key: Buffer, name: string, value: string, slot: Slot = "current") =>
  Effect.gen(function*() {
    yield* secretName(name)
    if (!value) return yield* Effect.fail(new AdminError({ reason: "refusing to store an empty value" }))
    yield* exec(
      db,
      `INSERT INTO platform_secrets (name, slot, sealed) VALUES ($1, $2, $3)
       ON CONFLICT (name, slot) DO UPDATE SET sealed = EXCLUDED.sealed, updated_at = now(), updated_by = current_user`,
      [name, slot, seal(key, name, slot, value)]
    )
  })

export const removeSecret = (db: Queryable, name: string, slot: Slot = "current") =>
  exec(db, "DELETE FROM platform_secrets WHERE name = $1 AND slot = $2 RETURNING name", [name, slot]).pipe(
    Effect.map((r) => r.length > 0)
  )

/** Names and when they changed. Never values. */
export const listSecrets = (db: Queryable) =>
  exec(db, "SELECT name, slot, updated_at, updated_by FROM platform_secrets ORDER BY name, slot")

/**
 * Seals every value with `key`. Safe to repeat: values already on it are left, and a value written meanwhile is not
 * overwritten. Fails, changing nothing further, on a value neither key opens.
 */
export const rekeySecrets = (db: Queryable, key: Buffer, previous: Buffer) =>
  Effect.gen(function*() {
    const rows = (yield* exec(db, "SELECT name, slot, sealed FROM platform_secrets ORDER BY name, slot")) as {
      name: string
      slot: Slot
      sealed: Uint8Array
    }[]
    let changed = 0
    for (const row of rows) {
      const sealed = Buffer.from(row.sealed)
      const next = yield* Effect.try({
        try: () => {
          try {
            open(key, row.name, row.slot, sealed)
            return undefined
          } catch {
            return seal(key, row.name, row.slot, open(previous, row.name, row.slot, sealed))
          }
        },
        catch: () => new AdminError({ reason: `${row.name} (${row.slot}) opens with neither key` })
      })
      if (!next) continue
      const updated = yield* exec(
        db,
        "UPDATE platform_secrets SET sealed = $4 WHERE name = $1 AND slot = $2 AND sealed = $3 RETURNING name",
        [row.name, row.slot, sealed, next]
      )
      changed += updated.length
    }
    return changed
  })

/** Lets an existing database role read one of the tables, and nothing more. */
export const grantReader = (db: Queryable, role: string, table: "platform_secrets" | "platform_config") =>
  /^[a-z_][a-z0-9_]{0,62}$/.test(role)
    ? Effect.asVoid(exec(db, `GRANT SELECT ON ${table} TO "${role}"`))
    : Effect.fail(new AdminError({ reason: `not a role name: ${role}` }))

const DOCUMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/

export const putDocument = (db: Queryable, name: string, body: string) =>
  Effect.gen(function*() {
    if (!DOCUMENT.test(name)) return yield* Effect.fail(new AdminError({ reason: `not a document name: ${name}` }))
    yield* Effect.try({
      try: () => JSON.parse(body) as unknown,
      catch: () => new AdminError({ reason: `${name} is not JSON` })
    })
    yield* exec(
      db,
      `INSERT INTO platform_config (name, body) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, updated_at = now(), updated_by = current_user`,
      [name, body]
    )
  })

export const removeDocument = (db: Queryable, name: string) =>
  exec(db, "DELETE FROM platform_config WHERE name = $1 RETURNING name", [name]).pipe(Effect.map((r) => r.length > 0))

export const listDocuments = (db: Queryable) =>
  exec(db, "SELECT name, updated_at, updated_by FROM platform_config ORDER BY name")
