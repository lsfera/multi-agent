import { type TenantId, TenantIdSchema } from "@agent-platform/contracts"
import { Data, Schema } from "effect"
import type { TenantMove } from "../domain/moves"
import type { Queryable } from "./migrations"
import { insertInto, LEFT, MOVED, type MovedTable, recordHashesOf, rowsOf } from "./tenant-rows"

// A tenant's data on its way from one installation's database to another's: read out as lines, written in, compared, and
// erased where it was. The rows are JSON that Postgres wrote and Postgres reads: nothing here looks into one, so that a
// number, a time or an old row this release would write otherwise arrives as it was.
//
// Both sides say what they hold of each table: how many rows, and a hash of them all. The two must be equal when the
// data is written (`importTenant`), and again when the source lets the tenant go (`leaveTenant`), so that a row that was
// changed in the file, lost on the way or written meanwhile is found, and which table it is in.

/** Why a step was not done. Everything it had written is undone. */
export class NotMoved extends Data.TaggedError("NotMoved")<{ reason: string }> {
  override get message() {
    return this.reason
  }
}
const no = (reason: string) => new NotMoved({ reason })

type Query = Queryable["query"]

const Digest = Schema.Struct({ rows: Schema.Number, sha256: Schema.String })
export const DigestsSchema = Schema.Record(Schema.String, Digest)
/** Of each table, how many rows the tenant has and their hash. */
export type Digests = typeof DigestsSchema.Type

export const FILE_FORMAT = "agent-platform/tenant.v1"

/** The first line of the file: what it holds, and how the tenant stood. */
export const FileHeaderSchema = Schema.Struct({
  format: Schema.Literal(FILE_FORMAT),
  tenant: TenantIdSchema,
  /** The version of the source's database: only the same one reads the rows. */
  database: Schema.Number,
  exportedAt: Schema.String,
  tables: DigestsSchema,
  /** Which schedules were paused by people (`TenantMove.schedules`). */
  schedules: Schema.Record(Schema.String, Schema.Boolean)
})
export type FileHeader = typeof FileHeaderSchema.Type
/** The last line: without it the file was cut. */
const END = "end"

const StandingRow = Schema.Struct({
  state: Schema.Literals(["paused", "arriving", "opening", "moved"]),
  doc: Schema.Unknown
})

/**
 * A transaction that sees the database as it was when it began, and under UTC. A write of someone else's to a row it
 * also writes ends it.
 */
const copying = <A>(db: Queryable, work: (query: Query) => Promise<A>): Promise<A> =>
  db.transaction(async ({ query }) => {
    await query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
    await query("SET LOCAL timezone = 'UTC'")
    return work(query)
  })

const digestOf = async (query: Query, t: MovedTable, tenant: TenantId) => {
  const { rows } = await query(
    `SELECT count(*)::int AS rows, encode(sha256(coalesce(string_agg(r.hash, ''::bytea ORDER BY r.hash), ''::bytea)), 'hex') AS sha256
      FROM (SELECT sha256(convert_to(q.row, 'UTF8')) AS hash FROM (${rowsOf(t)}) q) r`,
    [tenant]
  )
  return Schema.decodeUnknownSync(Digest)(rows[0])
}

const digestsOf = async (query: Query, tenant: TenantId): Promise<Digests> => {
  const out: Record<string, typeof Digest.Type> = {}
  for (const t of MOVED) out[t.name] = await digestOf(query, t, tenant)
  return out
}

/** The tables in which the two differ, each with both numbers of rows. */
const differences = (a: Digests, b: Digests): string[] =>
  MOVED.flatMap(({ name }) => {
    const [x, y] = [a[name], b[name]]
    return x !== undefined && y !== undefined && x.rows === y.rows && x.sha256 === y.sha256
      ? []
      : [`${name} (${x?.rows ?? 0} and ${y?.rows ?? 0} rows)`]
  })

const databaseVersion = async (query: Query): Promise<number> =>
  Number((await query("SELECT max(version) AS v FROM schema_migrations")).rows[0]?.v ?? 0)

const standingOf = async (query: Query, tenant: TenantId) => {
  const { rows } = await query("SELECT state, doc FROM tenant_moves WHERE tenant = $1 FOR UPDATE", [tenant])
  return rows[0] === undefined ? undefined : Schema.decodeUnknownSync(StandingRow)(rows[0])
}

const setStanding = (query: Query, move: TenantMove) =>
  query(
    `INSERT INTO tenant_moves (tenant, state, doc) VALUES ($1,$2,$3::jsonb)
      ON CONFLICT (tenant) DO UPDATE SET state = EXCLUDED.state, doc = EXCLUDED.doc`,
    [move.tenant, move.state, JSON.stringify(move)]
  )

/** How many rows of a table are read at a time: a run's record holds prompts and answers, up to some megabytes a row. */
const READ_AT_ONCE = 50

/**
 * Reads the tenant out, line by line: the header, every row, and the end. All of it as it was at one moment. Only of a
 * tenant that is paused, or has moved and is still here (the other installation may have been lost).
 */
export const exportTenant = (
  db: Queryable,
  tenant: TenantId,
  now: string,
  write: (line: string) => Promise<void>
): Promise<FileHeader> =>
  copying(db, async (query) => {
    const standing = await standingOf(query, tenant)
    if (standing?.state !== "paused" && standing?.state !== "moved") {
      throw no(`${tenant} is not paused: pause it first, so that nothing is written after the copy`)
    }
    const { erasedAt, schedules = {} } = standing.doc as TenantMove
    if (erasedAt) throw no(`the data of ${tenant} was erased here at ${erasedAt}`)
    const header: FileHeader = {
      format: FILE_FORMAT,
      tenant,
      database: await databaseVersion(query),
      exportedAt: now,
      tables: await digestsOf(query, tenant),
      schedules
    }
    await write(JSON.stringify(header))
    for (const t of MOVED) {
      await query(`DECLARE moved NO SCROLL CURSOR FOR ${rowsOf(t)}`, [tenant])
      for (;;) {
        const { rows } = await query(`FETCH ${READ_AT_ONCE} FROM moved`)
        for (const { row } of rows as Array<{ row: string }>) await write(`${t.name}\t${row}`)
        if (rows.length < READ_AT_ONCE) break
      }
      await query("CLOSE moved")
    }
    await write(END)
    return header
  })

/** Deletes the tenant's rows of these tables, as the database lets it for one that does not work here. */
const eraseRows = async (query: Query, tenant: TenantId, tables: readonly MovedTable[]) => {
  await query("SELECT set_config('platform.erase', $1, true)", [tenant])
  // Whose a run's rows are is known by the run, so the runs go last.
  for (const t of [...tables].reverse()) {
    // A grant that is being removed is not moved, but erased.
    const own = t.name === "plugin_grants" ? "t.tenant = $1" : t.own
    await query(`DELETE FROM ${t.name} t WHERE ${own}`, [tenant])
  }
}
const eraseLeft = async (query: Query, tenant: TenantId) => {
  for (const name of Object.keys(LEFT)) await query(`DELETE FROM ${name} WHERE tenant = $1`, [tenant])
}

/**
 * What the tenant has here beyond what a worker writes by itself when it is started for a tenant: its agents, their
 * versions, and that they were registered.
 */
const usedHere = async (query: Query, tenant: TenantId): Promise<string[]> => {
  const used: string[] = []
  for (const t of MOVED) {
    const byWorkers = t.name === "definition_versions"
      ? " AND t.created_by <> 'worker'"
      : t.name === "audit"
      ? " AND t.step <> 'agent.registered'"
      : ""
    const { rows } = await query(`SELECT 1 FROM ${t.name} t WHERE ${t.own}${byWorkers} LIMIT 1`, [tenant])
    if (rows.length > 0) used.push(t.name)
  }
  return used
}

/** Rows are written this many, or this many characters, at a time. */
const WRITE_ROWS = 500
const WRITE_CHARS = 8_000_000

/** Writes the rows of one table, each line `<table>\t<row>`, from this line on. Gives the first line that is not one. */
const insertRows = async (query: Query, t: MovedTable, first: string, next: () => Promise<string>) => {
  let batch: string[] = []
  let chars = 0
  const flush = async () => {
    if (batch.length > 0) await query(insertInto(t), [`[${batch.join(",")}]`])
    batch = []
    chars = 0
  }
  let line = first
  for (; line.startsWith(`${t.name}\t`); line = await next()) {
    if (batch.length >= WRITE_ROWS || chars >= WRITE_CHARS) await flush()
    batch.push(line.slice(t.name.length + 1))
    chars += line.length
  }
  await flush()
  return line
}

/** A name of the tenant's that another here has: Postgres says which. */
const inWords = (e: unknown, tenant: TenantId): unknown => {
  const { code, detail, table } = e as { code?: string; detail?: string; table?: string }
  const meanwhile = no("something else wrote to this tenant's data meanwhile: import it again")
  if (code === "23505") {
    // A worker of its own that was started just now.
    if (table === "definition_versions" && detail?.includes(`=(${tenant},`)) return meanwhile
    const id = /\)=\((.*)\) already exists/.exec(detail ?? "")?.[1] ?? "an id"
    return no(
      table === "job_definitions"
        ? `the job id ${id} is taken here by another tenant: a job's id is used once in an installation`
        : `${id} is in ${table} here already, as another tenant's`
    )
  }
  return code === "40001" || code === "40P01" ? meanwhile : e
}

/** What was read of the file's first line, or why it is not one this installation can take. */
export const readHeader = (line: string | undefined): FileHeader => {
  let raw: unknown
  try {
    raw = JSON.parse(line ?? "")
  } catch {
    throw no("this is not a tenant's file")
  }
  const format = (raw as { format?: unknown } | null)?.format
  if (format !== FILE_FORMAT) throw no(`the file is of another format (${String(format)})`)
  return Schema.decodeUnknownSync(FileHeaderSchema)(raw)
}

/**
 * Writes a tenant in, all or nothing, and leaves it `arriving`. It may have arrived before (then the file replaces it),
 * or have left from here: then what it left on record must be in the file, and is replaced by it. Refused when the
 * tenant is at work here, or anything but its workers has written something of it.
 */
export const importTenant = async (
  db: Queryable,
  tenant: TenantId,
  now: string,
  source: AsyncIterable<string>
): Promise<{ readonly header: FileHeader; readonly tables: Digests }> => {
  const lines = source[Symbol.asyncIterator]()
  const next = async () => {
    const { done, value } = await lines.next()
    if (done) throw no("the file ends before its end: it was cut")
    return value
  }
  const header = readHeader((await lines.next()).value)
  if (header.tenant !== tenant) throw no(`the file is of ${header.tenant}, not of ${tenant}`)
  try {
    const tables = await copying(db, async (query) => {
      const database = await databaseVersion(query)
      if (database !== header.database) {
        throw no(
          `the file is of a database at version ${header.database}, and this one is at ${database}: bring both to one release`
        )
      }
      const standing = await standingOf(query, tenant)
      if (standing?.state === "paused" || standing?.state === "opening") {
        throw no(`${tenant} works here${standing.state === "paused" ? ", and is paused" : ""}`)
      }
      if (standing === undefined) {
        const used = await usedHere(query, tenant)
        if (used.length > 0) {
          throw no(`${tenant} is at work here: it has rows in ${used.join(", ")}`)
        }
      }
      const cameBack = standing?.state === "moved" && (standing.doc as TenantMove).erasedAt === undefined
      const record = MOVED.filter((t) => t.record)
      if (cameBack) {
        for (const t of record) {
          await query(`CREATE TEMP TABLE was_${t.name} ON COMMIT DROP AS ${recordHashesOf(t)}`, [tenant])
        }
      }
      await setStanding(query, { tenant, state: "arriving", since: now, schedules: header.schedules })
      // One table after the other, each counted when it is written. The last, where the tenant's workers write too, is
      // touched only then, so that they wait for seconds and not for as long as all the runs take.
      const last = MOVED.at(-1)
      await eraseRows(query, tenant, MOVED.filter((t) => t !== last))
      const written: Record<string, Digests[string]> = {}
      const lost: string[] = []
      let line = await next()
      for (const t of MOVED) {
        if (t === last) await eraseRows(query, tenant, [t])
        line = await insertRows(query, t, line, next)
        written[t.name] = await digestOf(query, t, tenant)
        if (!cameBack || !t.record) continue
        const { rows } = await query(
          `SELECT count(*)::int AS n FROM (SELECT hash FROM was_${t.name} EXCEPT ALL ${recordHashesOf(t)}) lost`,
          [tenant]
        )
        if (rows[0]?.n !== 0) lost.push(`${rows[0]?.n} rows of ${t.name}`)
      }
      if (line !== END) throw no("the file holds what is not a tenant's, or in another order")
      const wrong = differences(header.tables, written)
      if (wrong.length > 0) {
        throw no(`what the file says it holds and what was in it differ: ${wrong.join(", ")}`)
      }
      if (lost.length > 0) {
        throw no(
          `${
            lost.join(", ")
          } that ${tenant} left here are not in the file, or not the same: erase what it left here first, if that is right`
        )
      }
      return written
    })
    // Its workers announce their agents again, and what they serve is kept with the versions that came. Not in the
    // transaction: they write here at any time, and that would undo it.
    await eraseLeft(db.query, tenant)
    return { header, tables }
  } catch (e) {
    throw inWords(e, tenant)
  }
}

/**
 * The source lets the tenant go: from now on it works at `to`. Only when the target holds what is here now, to the row:
 * `imported` is what the target said it wrote. Otherwise something was written since the copy, and it is copied again.
 */
export const leaveTenant = (
  db: Queryable,
  tenant: TenantId,
  now: string,
  to: string,
  imported: Digests
): Promise<void> =>
  copying(db, async (query) => {
    const standing = await standingOf(query, tenant)
    if (standing?.state !== "paused") throw no(`${tenant} is not paused here`)
    const wrong = differences(await digestsOf(query, tenant), imported)
    if (wrong.length > 0) {
      throw no(
        `what is here is not what the other installation wrote: ${wrong.join(", ")}. Copy the tenant again`
      )
    }
    const { schedules } = standing.doc as TenantMove
    await setStanding(query, { tenant, state: "moved", since: now, to, schedules })
  })

/**
 * Deletes what a tenant that has moved left here, and keeps a list of it: how many rows of each table, and their hash.
 * Where it moved to stays known.
 */
export const eraseTenant = (db: Queryable, tenant: TenantId, now: string): Promise<Digests> =>
  copying(db, async (query) => {
    const standing = await standingOf(query, tenant)
    const move = standing?.doc as TenantMove | undefined
    if (standing?.state !== "moved" || !move) throw no(`${tenant} has not moved away from here`)
    if (move.erasedAt) throw no(`the data of ${tenant} was erased already, at ${move.erasedAt}`)
    const tables = await digestsOf(query, tenant)
    await eraseRows(query, tenant, MOVED)
    await eraseLeft(query, tenant)
    await query("INSERT INTO tenant_erasures (tenant, erased_at, doc) VALUES ($1,$2,$3::jsonb)", [
      tenant,
      now,
      JSON.stringify({ movedTo: move.to, movedAt: move.since, tables })
    ])
    const { schedules: _, ...kept } = move
    await setStanding(query, { ...kept, erasedAt: now })
    return tables
  })

/** What the tenant holds here, table by table. */
export const tenantDigests = (db: Queryable, tenant: TenantId): Promise<Digests> =>
  copying(db, (query) => digestsOf(query, tenant))

/** The version of the database, and the tables in which the tenant has something that its workers did not write. */
export const tenantAt = (db: Queryable, tenant: TenantId) =>
  copying(db, async (query) => ({ database: await databaseVersion(query), used: await usedHere(query, tenant) }))
