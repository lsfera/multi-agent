import { storePool } from "@agent-platform/control-api"
import { type ChildProcess, spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"

// One command per demo, instead of five launch configurations: the control API, the generic worker, the console, the
// demo's own API when it has one, then the demo's setup (demo-test). Ctrl-C stops them all.
//   pnpm demo <holidays|travel|travel-stripe|trip> [--fresh] [--memory]
// Data is kept between restarts in a database of its own (platform_demo) next to the devcontainer's, unless --memory.
// --fresh empties it first. Temporal is the devcontainer's, so schedules of admitted jobs are kept there too.

const root = fileURLToPath(new URL("../../../", import.meta.url))

interface Demo {
  readonly file: string
  /** The made-up travel API on :8899. */
  readonly travelApi: boolean
  /** Keys from the gitignored .env at the repository root, for the API and the worker. */
  readonly needs: ReadonlyArray<string>
  /** Starts the two third-party MCP servers in containers (needs Docker). */
  readonly servers?: boolean
  readonly then: string
}

const DEMOS: Readonly<Record<string, Demo>> = {
  holidays: {
    file: "agents/examples/holidays/demo.json",
    travelApi: false,
    needs: [],
    then: "The job ran once as a test; run it again from Jobs as Bob."
  },
  travel: {
    file: "agents/examples/travel/demo.json",
    travelApi: true,
    needs: [],
    then: "Sign in as Dave and open Chat; approve the invoice as Alice."
  },
  trip: {
    file: "agents/examples/travel/demo-trip.json",
    travelApi: true,
    needs: [],
    servers: true,
    then: [
      "Sign in as Dave, open Chat and write: Ana and Ben are going to the Yarra Jazz Week in Melbourne. Pick a travel",
      "day that is not a public holiday, find each the cheapest economy flight, and invoice them.",
      "Approve as Alice. Or let a script play both and say what held: pnpm --filter @agent-platform/worker trip-check"
    ].join("\n")
  },
  "travel-stripe": {
    file: "agents/examples/travel/demo-stripe.json",
    travelApi: true,
    needs: ["SECRET_STRIPE_ACME"],
    then: [
      "Sign in as Dave and open Chat; approve the payment page as Alice, then pay it with 4242 4242 4242 4242.",
      "For the payment to start the booking run, forward Stripe's events here and put the secret it prints",
      "(whsec_...) in .env as SECRET_HOOK_ACME_STRIPE, then run this again:",
      "  stripe listen --events checkout.session.completed --forward-to localhost:8788/hooks/travel-paid"
    ].join("\n")
  }
}

const args = process.argv.slice(2)
const name = args.find((a) => !a.startsWith("--")) ?? ""
const demo = DEMOS[name]
if (!demo) {
  console.error(`usage: pnpm demo <${Object.keys(DEMOS).join("|")}> [--fresh] [--memory]`)
  process.exit(2)
}
const fresh = args.includes("--fresh")
const memory = args.includes("--memory")

/** The gitignored .env, if there is one: given to the API and the worker only, never printed. */
const dotenv = (): Record<string, string> => {
  const path = `${root}.env`
  if (!existsSync(path)) return {}
  return Object.fromEntries(Object.entries(parseEnv(readFileSync(path, "utf8"))).flatMap(([k, v]) => v ? [[k, v]] : []))
}
const secrets = dotenv()
const missing = demo.needs.filter((k) => !secrets[k] && !process.env[k])
if (missing.length > 0) {
  console.error(`${name} needs ${missing.join(", ")} in .env at the repository root (gitignored).`)
  process.exit(2)
}

/** The demo's own database beside the devcontainer's: same server and login, database platform_demo. */
const demoDatabase = async (): Promise<string | undefined> => {
  if (memory) return undefined
  const given = process.env.DEMO_DATABASE_URL ?? process.env.DATABASE_URL
  if (!given) {
    console.log("no DATABASE_URL or DEMO_DATABASE_URL: keeping the demo's data in memory, gone when it stops")
    return undefined
  }
  const url = new URL(given)
  if (!process.env.DEMO_DATABASE_URL) url.pathname = "/platform_demo"
  const db = decodeURIComponent(url.pathname.slice(1))
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(db)) throw new Error(`not a database name this will make: ${db}`)
  const admin = new URL(url)
  admin.pathname = "/postgres"
  const pool = storePool(admin.href)
  try {
    if (fresh) {
      await pool.query(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`)
      console.log(`database ${db}: emptied`)
    }
    const there = await pool.query("SELECT 1 FROM pg_database WHERE datname = $1", [db])
    if (there.rowCount === 0) {
      await pool.query(`CREATE DATABASE "${db}"`)
      console.log(`database ${db}: made`)
    } else console.log(`database ${db}: kept from last time (--fresh to start empty)`)
  } finally {
    await pool.end()
  }
  return url.href
}

const children: ChildProcess[] = []
let stopping = false

const stopAll = (code: number) => {
  if (stopping) return
  stopping = true
  for (const c of children) {
    // Each child leads its own process group, so pnpm's own children stop too.
    if (c.pid !== undefined && c.exitCode === null) {
      try {
        process.kill(-c.pid, "SIGTERM")
      } catch {
        // already gone
      }
    }
  }
  setTimeout(() => process.exit(code), 3_000).unref()
  void Promise.all(children.map((c) => c.exitCode === null ? new Promise((r) => c.once("exit", r)) : undefined))
    .then(() => process.exit(code))
}
process.once("SIGINT", () => stopAll(0))
process.once("SIGTERM", () => stopAll(0))

/** Starts one part with its output prefixed. A part that stops by itself stops the demo, unless it is `once`. */
const start = (label: string, command: string[], env: Record<string, string>, once = false) =>
  new Promise<number>((resolve) => {
    const child = spawn("pnpm", command, {
      cwd: root,
      env: { ...process.env, ...env, FORCE_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true
    })
    children.push(child)
    const prefix = `[${label}]`.padEnd(10)
    for (const stream of [child.stdout, child.stderr]) {
      let rest = ""
      stream?.on("data", (chunk: Buffer) => {
        const lines = (rest + chunk.toString()).split("\n")
        rest = lines.pop() ?? ""
        for (const line of lines) process.stdout.write(`${prefix} ${line}\n`)
      })
    }
    child.once("exit", (code) => {
      resolve(code ?? 1)
      if (!once && !stopping) {
        console.log(`${prefix} stopped (${code}): stopping the demo`)
        stopAll(1)
      }
    })
  })

const ready = async (url: string) => {
  for (let i = 0; i < 120; i++) {
    try {
      if ((await fetch(url)).ok) return
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 1_000))
  }
  throw new Error(`${url} did not come up`)
}

/**
 * The MCP servers in containers and a catalog that names where they listen: the reviewed entries as they are, at the
 * addresses Docker gave. They go when this process does.
 */
const mcpServers = async (): Promise<Record<string, string>> => {
  const { startTimeServer, startTripDirectory, tripCatalogRoot } = await import("@agent-platform/testing")
  console.log("starting the traveller directory and the time server in containers...")
  const [directory, time] = await Promise.all([startTripDirectory(), startTimeServer()])
  const catalog = await mkdtemp(join(tmpdir(), "demo-catalog-"))
  for (const [id, url] of [["trip-directory", directory.url], ["time", time.url]] as const) {
    await mkdir(join(catalog, id))
    const entry = JSON.parse(await readFile(join(tripCatalogRoot, id, "entry.json"), "utf8"))
    await writeFile(join(catalog, id, "entry.json"), JSON.stringify({ ...entry, hosted: { url } }))
    await writeFile(join(catalog, id, "manifest.json"), await readFile(join(tripCatalogRoot, id, "manifest.json")))
  }
  // A public server, reached at its reviewed address: nothing to start.
  await cp(join(tripCatalogRoot, "skiplagged"), join(catalog, "skiplagged"), { recursive: true })
  return { CATALOG_DIR: catalog }
}

const databaseUrl = await demoDatabase()
const servers = demo.servers ? await mcpServers() : {}
const withKeys = { ...secrets }
void start("api", ["--filter", "@agent-platform/control-api", "dev"], {
  ...withKeys,
  DATABASE_URL: databaseUrl ?? "",
  ...servers,
  JOBS_DIR: `${root}jobs`,
  OTEL_EXPORTER_OTLP_ENDPOINT: ""
})
if (demo.travelApi) void start("travel", ["--filter", "@agent-platform/travel-example", "api"], {})
void start("worker", ["--filter", "@agent-platform/worker", "start"], {
  ...withKeys,
  ...servers,
  REST_INTERNAL_HOSTS: "localhost"
})
void start("console", ["--filter", "@agent-platform/console", "dev", "--strictPort"], {})

await ready("http://localhost:8787/auth/config")
const setup = await start("setup", ["--filter", "@agent-platform/worker", "demo-test", `${root}${demo.file}`], {}, true)
console.log(
  setup === 0
    ? `\n${name} is ready at http://localhost:5173. ${demo.then}\nCtrl-C stops it all.`
    : `\nthe setup of ${name} failed (see [setup] above); the rest keeps running. Ctrl-C stops it all.`
)
