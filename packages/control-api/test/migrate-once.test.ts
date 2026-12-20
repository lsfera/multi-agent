import { startPostgres } from "@agent-platform/testing"
import { spawn } from "node:child_process"
import { createServer } from "node:net"
import pg from "pg"
import { afterAll, describe, expect, it } from "vitest"

// The real process, as a deployment runs it: one migration job (MIGRATE=only), then API instances that only check (MIGRATE=off).
const postgres = await startPostgres()
afterAll(() => postgres.stop())

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })

const run = async (databaseUrl: string, extra: Record<string, string>, until: "exit" | "ready") => {
  const port = await freePort()
  const { TEMPORAL_ADDRESS: _t, DATABASE_URL: _d, OIDC_ISSUER: _o, MIGRATE: _m, ...env } = process.env
  let output = ""
  const child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
    env: {
      ...env,
      AUTH_MODE: "dev",
      PORT: String(port),
      HOOK_PORT: String(await freePort()),
      DATABASE_URL: databaseUrl,
      ...extra
    },
    stdio: ["ignore", "pipe", "pipe"]
  })
  child.stdout.on("data", (d) => (output += d))
  child.stderr.on("data", (d) => (output += d))
  const exited = new Promise<number | null>((resolve) => child.once("exit", resolve))
  if (until === "exit") return { code: await exited, output }
  for (let i = 0; i < 150; i++) {
    if (await fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.status === 200, () => false)) {
      child.kill("SIGKILL")
      return { code: 0, output }
    }
    if (child.exitCode !== null) break
    await new Promise((r) => setTimeout(r, 200))
  }
  child.kill("SIGKILL")
  return { code: await exited, output }
}

const tables = async (url: string) => {
  const c = new pg.Client({ connectionString: url })
  await c.connect()
  try {
    return (await c.query("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'")).rows[0].n as number
  } finally {
    await c.end()
  }
}

describe("migrating once", () => {
  it("an instance with MIGRATE=off refuses an unmigrated database and leaves it as it was", async () => {
    const url = await postgres.database()
    const { code, output } = await run(url, { MIGRATE: "off" }, "ready")
    expect(code).toBe(1)
    expect(output).toMatch(/not migrated/)
    expect(await tables(url)).toBe(0)
  }, 60_000)

  it("the migration job applies the migrations and ends; instances then start without migrating", async () => {
    const url = await postgres.database()
    const job = await run(url, { MIGRATE: "only" }, "exit")
    expect(job.code).toBe(0)
    expect(job.output).toMatch(/migrations applied/)
    expect(await tables(url)).toBeGreaterThan(10)
    const api = await run(url, { MIGRATE: "off" }, "ready")
    expect(api.code).toBe(0) // it was ready
  }, 90_000)

  it("the migration job needs the database and says so", async () => {
    const { DATABASE_URL: _d, ...env } = process.env
    const child = spawn(process.execPath, ["--import", "tsx", "src/edge/server.ts"], {
      env: { ...env, MIGRATE: "only" },
      stdio: "ignore"
    })
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(1)
  }, 60_000)
})
