import { Effect } from "effect"
import type pg from "pg"
import { describe, expect, it } from "vitest"
import { tenantId } from "../src/domain/ids"
import type { MoveState } from "../src/domain/moves"
import { poolQueryable } from "../src/store/migrations"
import {
  type Digests,
  eraseTenant,
  exportTenant,
  importTenant,
  leaveTenant,
  tenantDigests
} from "../src/store/tenant-copy"
import { LEFT, MOVED, PLATFORM, rowsOf } from "../src/store/tenant-rows"
import { freshStore } from "./support/store"
import { seedTenant } from "./support/tenant"

// A tenant's data from one real database to another and back, and what is refused on the way.

const acme = tenantId("acme")
const globex = tenantId("globex")
const now = "2026-12-25T12:00:00.000Z"
const schedules = { "acme-digest": true }

const place = async () => {
  const { pool, store } = await freshStore()
  const db = poolQueryable(pool)
  const stand = (state: MoveState, from?: MoveState, more = {}) =>
    Effect.runPromise(store.setMove(from, { tenant: acme, state, since: now, schedules, ...more }))
  const digests = () => tenantDigests(db, acme)
  return { db, digests, pool, stand, store }
}
type Place = Awaited<ReturnType<typeof place>>

const exported = async (from: Place) => {
  const lines: string[] = []
  await exportTenant(from.db, acme, now, async (line) => void lines.push(line))
  return lines
}
async function* fileOf(lines: readonly string[]) {
  yield* lines
}
const imported = (to: Place, lines: readonly string[]) => importTenant(to.db, acme, now, fileOf(lines))

/** A paused tenant at one place with everything it can have, another tenant beside it, and an empty second place. */
const twoPlaces = async () => {
  const [from, to] = await Promise.all([place(), place()])
  await seedTenant(from.pool, "acme")
  await seedTenant(from.pool, "globex")
  await from.stand("paused")
  return { from, to }
}

const rows = async (pool: pg.Pool, text: string, ...values: unknown[]) => (await pool.query(text, values)).rows
const total = async (p: Place, tenant: string) =>
  Object.fromEntries(
    await Promise.all(MOVED.map(async (t) => {
      const [found] = await rows(p.pool, `SELECT count(*)::int AS n FROM (${rowsOf(t)}) q`, tenant)
      return [t.name, found.n as number] as const
    }))
  )

describe("a tenant's rows", () => {
  it("every table of the schema is moved, left or the platform's, and a moved one names every column", async () => {
    const { pool } = await place()
    const found = await rows(
      pool,
      `SELECT c.table_name AS name, array_agg(c.column_name::text ORDER BY c.column_name) AS columns
        FROM information_schema.columns c JOIN information_schema.tables USING (table_schema, table_name)
        WHERE table_schema = 'public' AND table_type = 'BASE TABLE' GROUP BY 1 ORDER BY 1`
    )
    const known = [...MOVED.map((t) => t.name), ...Object.keys(LEFT), ...Object.keys(PLATFORM)]
    // The two of arc-config are made by its own command, only where secrets or configuration are kept in the database.
    expect(found.map((t) => t.name)).toEqual(known.filter((n) => !n.startsWith("platform_")).sort())
    for (const t of MOVED) {
      const columns: string[] = found.find((f) => f.name === t.name).columns
      expect([...t.columns, ...(t.inOrder ? ["seq"] : [])].sort(), t.name).toEqual([...columns].sort())
    }
  })

  it("the seeded tenant of these tests has a row in every moved table", async () => {
    const { from } = await twoPlaces()
    for (const [name, n] of Object.entries(await total(from, "acme"))) expect(n, name).toBeGreaterThan(0)
  })
})

describe("moving a tenant's data", () => {
  it("arrives to the row, beside others, and only its own", async () => {
    const { from, to } = await twoPlaces()
    await seedTenant(to.pool, "initech")
    const before = await total(to, "initech")
    const { header, tables } = await imported(to, await exported(from))
    expect(tables).toEqual(await from.digests())
    expect(header).toMatchObject({ tenant: "acme", schedules })
    expect(await total(to, "acme")).toEqual(await total(from, "acme"))
    expect(await total(to, "globex")).toMatchObject({ runs: 0, audit: 0, definition_versions: 0 })
    expect(await total(to, "initech")).toEqual(before)
    expect(await Effect.runPromise(to.store.getMove(acme))).toEqual({
      tenant: "acme",
      state: "arriving",
      since: now,
      schedules
    })
    // What a trip through JavaScript would have changed.
    const read = (p: Place) =>
      rows(
        p.pool,
        `SELECT r.summary::text, r.started_at::text, (SELECT amount::text FROM approvals WHERE id = 'appr-' || r.id || '-1'),
          (SELECT string_agg(doc, '|' ORDER BY seq) FROM run_events WHERE run_id = r.id) AS record,
          (SELECT string_agg(step, '|' ORDER BY seq) FROM audit WHERE run_id = r.id) AS audit
          FROM runs r WHERE tenant = 'acme' ORDER BY id`
      )
    expect(await read(to)).toEqual(await read(from))
    expect((await read(to))[0]).toMatchObject({ amount: "1000.400", audit: "step 1|step 2|step 3" })
  })

  it("leaves an installed server to be installed anew, a hosted one as it is, and one being removed behind", async () => {
    const { from, to } = await twoPlaces()
    await imported(to, await exported(from))
    const grants = (await rows(to.pool, "SELECT doc FROM plugin_grants ORDER BY server_id")).map((r) => r.doc)
    expect(grants).toEqual([
      {
        tenant: "acme",
        serverId: "kb",
        entryHash: "sha256:k",
        tools: ["kb.search"],
        desired: "installed",
        phase: "pending",
        steps: []
      },
      expect.objectContaining({ serverId: "wiki", phase: "ready", url: "https://wiki.example/mcp" })
    ])
    expect(await rows(to.pool, "SELECT 1 FROM agents UNION ALL SELECT 1 FROM outbox")).toEqual([])
  })

  it("moves some thousands of rows, in order, more than are read or written at a time", async () => {
    const { from, to } = await twoPlaces()
    await from.pool.query(
      `INSERT INTO run_events (id, run_id, ts, doc)
        SELECT 'e' || n, 'run-acme-digest-1', now(), repeat('x', 3000) || n FROM generate_series(1, 4000) n`
    )
    const { tables } = await imported(to, await exported(from))
    expect(tables.run_events?.rows).toBe(4006)
    const last = await rows(
      to.pool,
      "SELECT right(doc, 4) AS n FROM run_events WHERE run_id = 'run-acme-digest-1' ORDER BY seq DESC LIMIT 1"
    )
    expect(last).toEqual([{ n: "4000" }])
  })

  it("is not read out while it works", async () => {
    const p = await place()
    await seedTenant(p.pool, "acme")
    await expect(exported(p)).rejects.toThrow("acme is not paused")
    await p.stand("arriving")
    await expect(exported(p)).rejects.toThrow("acme is not paused")
  })

  describe("is refused whole, with nothing written, when", () => {
    const nothing = async (to: Place) => {
      expect(Object.values(await total(to, "acme")).every((n) => n === 0)).toBe(true)
      expect(await Effect.runPromise(to.store.getMove(acme))).toBeUndefined()
    }

    it("the file was cut", async () => {
      const { from, to } = await twoPlaces()
      const lines = await exported(from)
      await expect(imported(to, lines.slice(0, 20))).rejects.toThrow("it was cut")
      await expect(imported(to, lines.slice(0, -1))).rejects.toThrow("it was cut")
      await expect(imported(to, [])).rejects.toThrow("not a tenant's file")
      await nothing(to)
    })

    it("a row was changed, left out, written twice or put in another order in the file", async () => {
      const { from, to } = await twoPlaces()
      const lines = await exported(from)
      const event = lines.findIndex((l) => l.startsWith("run_events\t"))
      const swapped = [...lines]
      ;[swapped[event], swapped[event + 1]] = [lines[event + 1]!, lines[event]!]
      const setting = lines.findIndex((l) => l.startsWith("tenant_settings\t"))
      const entry = lines.findIndex((l) => l.startsWith("audit\t"))
      for (
        const [broken, table] of [
          [lines.map((l) => l.replace("1000.400", "10.400")), "approvals (2 and 2 rows)"],
          [lines.filter((_, i) => i !== setting), "tenant_settings (1 and 0 rows)"],
          [lines.flatMap((l, i) => i === entry ? [l, l] : [l]), "audit (7 and 8 rows)"],
          [swapped, "run_events (6 and 6 rows)"]
        ] as const
      ) await expect(imported(to, broken)).rejects.toThrow(table)
      await nothing(to)
    })

    it("it is another tenant's, of another format, or of a database at another version", async () => {
      const { from, to } = await twoPlaces()
      const lines = await exported(from)
      const header = JSON.parse(lines[0]!)
      const headed = (over: object) => [JSON.stringify({ ...header, ...over }), ...lines.slice(1)]
      await expect(importTenant(to.db, globex, now, fileOf(lines))).rejects.toThrow(
        "the file is of acme, not of globex"
      )
      await expect(imported(to, headed({ format: "agent-platform/tenant.v2" }))).rejects.toThrow("another format")
      await expect(imported(to, headed({ database: header.database - 1 }))).rejects.toThrow("bring both to one release")
      await expect(imported(to, ["PK\u0003\u0004", ...lines])).rejects.toThrow("not a tenant's file")
      await nothing(to)
    })

    it("a job's id is another tenant's there", async () => {
      const { from, to } = await twoPlaces()
      await to.pool.query("INSERT INTO job_definitions VALUES ('acme-digest','initech','{}')")
      await expect(imported(to, await exported(from))).rejects.toThrow("the job id acme-digest is taken here")
      await nothing(to)
    })

    it("the tenant is at work there", async () => {
      const { from, to } = await twoPlaces()
      const lines = await exported(from)
      await to.pool.query("INSERT INTO tenant_settings VALUES ('acme', true, 1, true)")
      await expect(imported(to, lines)).rejects.toThrow("acme is at work here: it has rows in tenant_settings")
      await to.stand("paused")
      await expect(imported(to, lines)).rejects.toThrow("acme works here, and is paused")
      expect(await total(to, "acme")).toMatchObject({ tenant_settings: 1, runs: 0 })
    })
  })

  it("takes the place of what the tenant's workers registered there before it came", async () => {
    const { from, to } = await twoPlaces()
    await to.pool.query("INSERT INTO agents VALUES ('acme','clerk','{}')")
    await to.pool.query(
      "INSERT INTO definition_versions VALUES ('acme','agent','sha256:acme','clerk','{}','worker',now())"
    )
    await to.pool.query(
      "INSERT INTO audit (run_id, ts, step, outcome, tenant) VALUES ('-',now(),'agent.registered','x','acme')"
    )
    const { tables } = await imported(to, await exported(from))
    expect(tables).toEqual(await from.digests())
    // Gone too, so that the workers announce them again and what they serve is kept again.
    expect(await rows(to.pool, "SELECT 1 FROM agents")).toEqual([])
  })

  it("holds up nobody while the runs are written: the tenant's workers go on announcing what they serve", async () => {
    const { from, to } = await twoPlaces()
    const lines = await exported(from)
    const agent = {
      tenant: acme,
      id: "clerk",
      name: "C",
      description: "d",
      riskTier: "standard",
      capabilities: [],
      tools: [],
      limits: { maxSteps: 1, approvalTimeoutMs: 1 }
    } as const
    const announced = async (specHash: string) => {
      await Effect.runPromise(to.store.insertVersion({
        tenant: acme,
        kind: "agent",
        hash: specHash,
        name: "clerk",
        content: {},
        createdBy: "worker",
        createdAt: now
      } as never))
      await Effect.runPromise(to.store.announceAgent({ ...agent, capabilities: [], tools: [], specHash }, {}))
    }
    await announced("sha256:acme") // the version that also comes with the file
    async function* slowly() {
      for (const line of lines) {
        // Every run is written by now. A worker that had to wait for the rest would take a connection of the API with it.
        if (line.startsWith("write_ledger\t")) {
          await Promise.race([
            Promise.all([announced("sha256:acme"), announced("sha256:newer")]),
            new Promise((_, no) => setTimeout(() => no(new Error("the worker waits")), 3_000))
          ])
        }
        yield line
      }
    }
    const { tables } = await importTenant(to.db, acme, now, slowly())
    expect(tables).toEqual(await from.digests().then((d) => ({ ...d })))
    await announced("sha256:newer")
    expect((await Effect.runPromise(to.store.listAgents(acme))).map((a) => a.specHash)).toEqual(["sha256:newer"])
  })

  it("can be imported again before the switch: the newer copy replaces the older", async () => {
    const { from, to } = await twoPlaces()
    await imported(to, await exported(from))
    await to.pool.query("UPDATE tenant_settings SET amount_cap = 1")
    await from.pool.query("UPDATE tenant_settings SET amount_cap = 9 WHERE tenant = 'acme'")
    const { tables } = await imported(to, await exported(from))
    expect(tables).toEqual(await from.digests())
    expect(await rows(to.pool, "SELECT amount_cap::int AS cap FROM tenant_settings")).toEqual([{ cap: 9 }])
  })
})

describe("the switch", () => {
  const to = "https://own.example"
  it("lets the tenant go only when the target holds what is here now", async () => {
    const { from, to: target } = await twoPlaces()
    const { tables } = await imported(target, await exported(from))
    await from.pool.query("INSERT INTO audit (run_id, ts, step, outcome, tenant) VALUES ('-',now(),'late','x','acme')")
    await expect(leaveTenant(from.db, acme, now, to, tables)).rejects.toThrow(
      "audit (8 and 7 rows). Copy the tenant again"
    )
    expect(await Effect.runPromise(from.store.getMove(acme))).toMatchObject({ state: "paused" })
    const again = await imported(target, await exported(from))
    await leaveTenant(from.db, acme, now, to, again.tables)
    expect(await Effect.runPromise(from.store.getMove(acme))).toEqual({
      tenant: "acme",
      state: "moved",
      since: now,
      to,
      schedules
    })
    await expect(leaveTenant(from.db, acme, now, to, again.tables)).rejects.toThrow("is not paused here")
  })

  it("finds a row changed on the way although the file was made to agree with it", async () => {
    const { from, to: target } = await twoPlaces()
    const lines = (await exported(from)).map((l) => l.replace("1000.400", "10.400"))
    // The one who changed it also wrote the header anew, as the target would compute it.
    const forged = await place()
    await imported(forged, await exported(from))
    await forged.pool.query("UPDATE approvals SET amount = 10.400 WHERE amount = 1000.400")
    lines[0] = JSON.stringify({ ...JSON.parse(lines[0]!), tables: await forged.digests() })
    const { tables } = await imported(target, lines)
    await expect(leaveTenant(from.db, acme, now, to, tables)).rejects.toThrow("approvals (2 and 2 rows)")
  })
})

describe("the way back, and the end", () => {
  /** The tenant after a first move, working at the second place. */
  const moved = async () => {
    const { from, to } = await twoPlaces()
    const { tables } = await imported(to, await exported(from))
    await leaveTenant(from.db, acme, now, "https://own.example", tables)
    await Effect.runPromise(to.store.endMove(acme, "arriving"))
    return { from, to }
  }
  const more = async (p: Place) => {
    await p.pool.query(
      "INSERT INTO runs (id, tenant, agent_id, status, started_at, requester, summary) VALUES ('r2','acme','clerk','succeeded',now(),'zoe','{}')"
    )
    await p.pool.query("INSERT INTO audit (run_id, ts, step, outcome) VALUES ('r2',now(),'job.started','x')")
    await p.pool.query("DELETE FROM job_definitions WHERE tenant = 'acme'")
    await p.pool.query("UPDATE approvals SET status = 'rejected' WHERE status = 'pending'")
    await p.stand("paused")
  }

  it("comes back to what it left, with what was added, changed and taken away elsewhere", async () => {
    const { from, to } = await moved()
    await more(to)
    const { tables } = await imported(from, await exported(to))
    expect(tables).toEqual(await to.digests())
    expect(await total(from, "acme")).toMatchObject({ runs: 3, job_definitions: 0 })
    expect(await total(from, "globex")).toMatchObject({ runs: 2, job_definitions: 1 })
  })

  it("is refused when something it left on record does not come back", async () => {
    const { from, to } = await moved()
    await more(to)
    await to.pool.query("ALTER TABLE run_events DISABLE TRIGGER ALL")
    await to.pool.query("UPDATE run_events SET doc = 'another' WHERE id = 'run-acme-digest-1:2'")
    const lines = await exported(to)
    const was = await from.digests()
    await expect(imported(from, lines)).rejects.toThrow("1 rows of run_events that acme left here are not in the file")
    expect(await from.digests()).toEqual(was)
    // The operator may decide that what it left is not needed.
    await eraseTenant(from.db, acme, now)
    await imported(from, lines)
  })

  it("erases what a tenant that has moved left, keeps a list of it, and touches nobody else", async () => {
    const { from } = await moved()
    const was: Digests = await from.digests()
    const others = await total(from, "globex")
    expect(await eraseTenant(from.db, acme, now)).toEqual(was)
    expect(Object.values(await total(from, "acme")).every((n) => n === 0)).toBe(true)
    expect(await rows(from.pool, "SELECT tenant FROM agents UNION ALL SELECT tenant FROM outbox")).toEqual([
      { tenant: "globex" },
      { tenant: "globex" }
    ])
    expect(await rows(from.pool, "SELECT 1 FROM plugin_grants WHERE tenant = 'acme'")).toEqual([])
    expect(await total(from, "globex")).toEqual(others)
    expect(await rows(from.pool, "SELECT tenant, doc FROM tenant_erasures")).toEqual([
      { tenant: "acme", doc: { movedTo: "https://own.example", movedAt: now, tables: was } }
    ])
    // It is still known that it moved, and where.
    expect(await Effect.runPromise(from.store.getMove(acme))).toMatchObject({
      state: "moved",
      to: "https://own.example",
      erasedAt: now
    })
    await expect(eraseTenant(from.db, acme, now)).rejects.toThrow("was erased already")
    await expect(exported(from)).rejects.toThrow("was erased here")
  })

  it("erases nobody who works here", async () => {
    const { from, to } = await moved()
    await expect(eraseTenant(to.db, acme, now)).rejects.toThrow("acme has not moved away from here")
    await expect(eraseTenant(from.db, globex, now)).rejects.toThrow("globex has not moved away from here")
  })

  it("the database itself lets go of the record only of a tenant that does not work here, and only when named", async () => {
    const { from } = await moved()
    const as = (tenant: string, statement: string) =>
      from.db.transaction(async ({ query }) => {
        await query("SELECT set_config('platform.erase', $1, true)", [tenant])
        await query(statement)
      })
    for (const table of ["audit", "run_events", "definition_versions", "release_tests", "test_runs"]) {
      const refused = /append-only|immutable/
      await expect(from.pool.query(`DELETE FROM ${table}`), table).rejects.toThrow(refused)
      await expect(as("acme", `DELETE FROM ${table}`), `${table}, another's too`).rejects.toThrow(refused)
      await expect(as("globex", `DELETE FROM ${table}`), `${table}, one at work`).rejects.toThrow(refused)
      await expect(as("acme", `TRUNCATE ${table}`), table).rejects.toThrow(refused)
    }
    await expect(as("acme", "UPDATE audit SET outcome = 'x' WHERE tenant = 'acme'")).rejects.toThrow("append-only")
    await expect(from.pool.query("DELETE FROM tenant_erasures")).resolves.toBeDefined() // none yet: no row, no trigger
    await eraseTenant(from.db, acme, now)
    for (const change of [
      "DELETE FROM tenant_erasures",
      "UPDATE tenant_erasures SET tenant = 'x'",
      "TRUNCATE tenant_erasures"
    ]) {
      await expect(from.pool.query(change)).rejects.toThrow("erasures are append-only")
    }
  })
})
