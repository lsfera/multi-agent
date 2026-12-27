import { storePool } from "@agent-platform/control-api"
import { type ChildProcess, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseEnv } from "node:util"

// One command per demo, instead of five launch configurations: the control API, the generic worker, the console, the
// user manual, the demo's own API when it has one, then the demo's setup (demo-test). Ctrl-C stops them all.
//   pnpm demo <holidays|travel|travel-stripe|trip|supply|revenue|patterns> [--fresh] [--memory]
// Data is kept between restarts in a database of its own (platform_demo) next to the devcontainer's, unless --memory.
// --fresh empties it first. Temporal is the devcontainer's, so schedules of admitted jobs are kept there too.
// `supply` is two platforms, each with its own API, worker, console, database (platform_supply_a, _b) and task queue.

const root = fileURLToPath(new URL("../../../", import.meta.url))

/** One platform: its control API, generic worker and console. */
interface Platform {
  /** Told apart in the output when a demo has several. */
  readonly name: string
  /** What demo-test sets up on it. */
  readonly file: string
  readonly apiPort: number
  readonly hookPort: number
  readonly consolePort: number
  readonly database: string
  /** For its API and its worker. */
  readonly env: Readonly<Record<string, string>>
}

/** The one platform of most demos, on the usual ports. */
const single = (file: string, env: Record<string, string> = {}): ReadonlyArray<Platform> => [{
  name: "",
  file,
  apiPort: 8787,
  hookPort: 8788,
  consolePort: 5173,
  database: "platform_demo",
  env
}]

const supply = `${root}agents/examples/supply`
const supplyPlatform = (name: "a" | "b", ports: [number, number, number], env: Record<string, string>): Platform => ({
  name,
  file: `agents/examples/supply/platform-${name}/demo.json`,
  apiPort: ports[0],
  hookPort: ports[1],
  consolePort: ports[2],
  database: `platform_supply_${name}`,
  env: {
    AGENTS_DIR: `${supply}/platform-${name}/agents`,
    JOBS_DIR: `${supply}/platform-${name}/jobs`,
    SCOPES_FILE: `${supply}/platform-${name}/scopes.json`,
    SKILLS_DIR: `${supply}/skills`,
    // Two platforms on one Temporal: their own queues for runs, and their own schedules.
    TASK_QUEUE: `supply-${name}`,
    SCHEDULE_SCOPE: `supply-${name}`,
    ...env
  }
})

/** The tokens the two platforms call each other with: made anew at each start, never printed. */
const supplyTokens = { SECRET_A2A_ACME_STOCK: randomUUID(), SECRET_A2A_ACME_PURCHASING: randomUUID() }

interface Demo {
  /** Set up in this order: one that another calls comes first. */
  readonly platforms: ReadonlyArray<Platform>
  /** The package of the made-up API the demo plays against. */
  readonly fakeApi?: string
  /** Keys from the gitignored .env at the repository root, for the API and the worker. */
  readonly needs: ReadonlyArray<string>
  /** Starts the two third-party MCP servers in containers (needs Docker). */
  readonly servers?: boolean
  readonly then: string
}

const DEMOS: Readonly<Record<string, Demo>> = {
  supply: {
    platforms: [
      supplyPlatform("b", [8797, 8798, 5174], supplyTokens),
      supplyPlatform("a", [8787, 8788, 5173], { ...supplyTokens, PEER_CATALOG_DIR: `${supply}/platform-a/peers` })
    ],
    fakeApi: "@agent-platform/supply-example",
    needs: [],
    then: [
      "On platform A sign in as Bob and run \"A customer orders 40 bike lights\" from Jobs.",
      "On platform B (http://localhost:5174) sign in as Alice and approve the purchase order."
    ].join("\n")
  },
  revenue: {
    // An agent pack (packs/revenue), installed as a tenant admin would. The CRM's webhook secret is a public development
    // value, as the others in deploy/compose are.
    platforms: single("agents/examples/revenue/demo.json", { SECRET_CRM_HOOK: "demo-crm-hook" }),
    fakeApi: "@agent-platform/revenue-example",
    needs: [],
    then: [
      "Sign in as Dave. From Jobs run \"Chase overdue invoices\" (a lead agent and its team), and approve each reminder as Alice.",
      "Send the lead webhook with: pnpm --filter @agent-platform/revenue-example send-lead L-501 (then approve the write as Alice).",
      "\"Weekly revenue digest\" runs on its schedule, or by hand from Jobs.",
      "As Carol (tenant admin), Packs shows what was installed, and changes its settings or takes it away."
    ].join("\n")
  },
  patterns: {
    // The same made-up back office as revenue, under an API of its own, for the four orchestration patterns.
    platforms: single("agents/examples/patterns/demo.json"),
    fakeApi: "@agent-platform/revenue-example",
    needs: [],
    then: [
      "Sign in as Dave and run, from Jobs: \"A reply that passes review\" (reflection), \"Front desk routing\" (routing),",
      "\"Management pack\" (plan then execute) and \"Credit extension panel\" (voting). Open each run to see its members."
    ].join("\n")
  },
  holidays: {
    platforms: single("agents/examples/holidays/demo.json"),
    needs: [],
    then: "The job ran once as a test; run it again from Jobs as Bob."
  },
  travel: {
    platforms: single("agents/examples/travel/demo.json"),
    fakeApi: "@agent-platform/travel-example",
    needs: [],
    then: "Sign in as Dave and open Chat; approve the invoice as Alice."
  },
  trip: {
    platforms: single("agents/examples/travel/demo-trip.json"),
    fakeApi: "@agent-platform/travel-example",
    needs: [],
    servers: true,
    then: [
      "Sign in as Dave, open Chat and write: Ana and Ben are going to the Yarra Jazz Week in Melbourne. Pick a travel",
      "day that is not a public holiday, find each the cheapest economy flight, and invoice them.",
      "Approve as Alice. Or let a script play both and say what held: pnpm --filter @agent-platform/worker trip-check"
    ].join("\n")
  },
  "travel-stripe": {
    platforms: single("agents/examples/travel/demo-stripe.json"),
    fakeApi: "@agent-platform/travel-example",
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

/** The demo's own database beside the devcontainer's: same server and login, another database. */
const demoDatabase = async (name: string): Promise<string | undefined> => {
  if (memory) return undefined
  const given = process.env.DEMO_DATABASE_URL ?? process.env.DATABASE_URL
  if (!given) {
    console.log("no DATABASE_URL or DEMO_DATABASE_URL: keeping the demo's data in memory, gone when it stops")
    return undefined
  }
  const url = new URL(given)
  // DEMO_DATABASE_URL names the database of a demo with one platform; several need one each.
  if (!process.env.DEMO_DATABASE_URL || name !== "platform_demo") url.pathname = `/${name}`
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
    const prefix = `[${label}]`.padEnd(12)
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

const databases: Array<string | undefined> = []
for (const platform of demo.platforms) databases.push(await demoDatabase(platform.database))
const servers = demo.servers ? await mcpServers() : {}
const apiOf = (p: Platform) => `http://localhost:${p.apiPort}`
const label = (part: string, p: Platform) => p.name ? `${part} ${p.name}` : part

// Beside the console, which links to it. It may stop, as when another one has its port: the demo goes on without it.
void start("manual", ["--filter", "@agent-platform/manual", "dev"], {}, true)
if (demo.fakeApi) void start("fake api", ["--filter", demo.fakeApi, "api"], {})
for (const [i, p] of demo.platforms.entries()) {
  void start(label("api", p), ["--filter", "@agent-platform/control-api", "dev"], {
    ...secrets,
    DATABASE_URL: databases[i] ?? "",
    ...servers,
    ...p.env,
    PORT: String(p.apiPort),
    HOOK_PORT: String(p.hookPort),
    OTEL_EXPORTER_OTLP_ENDPOINT: ""
  })
  void start(label("worker", p), ["--filter", "@agent-platform/worker", "start"], {
    ...secrets,
    ...servers,
    ...p.env,
    CONTROL_API_URL: apiOf(p),
    REST_INTERNAL_HOSTS: "localhost"
  })
  void start(label("console", p), [
    "--filter",
    "@agent-platform/console",
    "dev",
    "--port",
    String(p.consolePort),
    "--strictPort",
    // Vite runs one dev server per project unless told otherwise, and each platform has its own.
    ...(demo.platforms.length > 1 ? ["--bypass-lock"] : [])
  ], { CONSOLE_API_URL: apiOf(p) })
}

// One at a time, in the order given: a platform is set up after those it calls.
const failed: string[] = []
for (const p of demo.platforms) {
  await ready(`${apiOf(p)}/auth/config`)
  const setup = await start(
    label("setup", p),
    ["--filter", "@agent-platform/worker", "demo-test", `${root}${p.file}`],
    { CONTROL_API_URL: apiOf(p) },
    true
  )
  if (setup !== 0) failed.push(`[${label("setup", p)}]`)
}
const at = [...demo.platforms].reverse()
  .map((p) => `${p.name ? `platform ${p.name.toUpperCase()} at ` : "at "}http://localhost:${p.consolePort}`)
  .join(", ")
console.log(
  failed.length > 0
    ? `\nthe setup of ${name} failed (see ${
      failed.join(" and ")
    } above); the rest keeps running. If an id is already taken, an earlier demo left it: --fresh starts empty. Ctrl-C stops it all.`
    : `\n${name} is ready ${at}. ${demo.then}\nCtrl-C stops it all.`
)
