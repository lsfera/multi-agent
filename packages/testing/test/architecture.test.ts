// Which package may depend on which. The layers, bottom to top:
//   contracts, cedar, telemetry, arc-config, arc-a2a   know nobody
//   arc-runtime                                         knows contracts and cedar
//   arc-llm, arc-mcp, arc-db                            know the runtime (arc-mcp and arc-db also arc-config), not each other
//   control-client                                      what a worker says to the API: knows the above, never control-api
//   control-api                                         the server: never control-client (only its tests use it)
//   console                                             knows contracts only
//   manual                                              knows nobody: it is made from docs/, in the console's colours
//   apps and agent examples                             use the above; nothing depends on them, but for operator, which
//                                                       makes an installation's keys as temporal-access does
// A package that is not in the table, or has a runtime dependency the table does not give it, fails here: change the
// table on purpose, in the same change as the dependency, and say why in CLAUDE.md.
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const root = new URL("../../../", import.meta.url).pathname

export const ALLOWED: Record<string, readonly string[]> = {
  "arc-a2a": [],
  "arc-config": [],
  cedar: [],
  contracts: [],
  telemetry: [],
  testing: [],
  "arc-runtime": ["cedar", "contracts"],
  "arc-llm": ["arc-runtime", "contracts"],
  "arc-mcp": ["arc-config", "arc-runtime"],
  "arc-db": ["arc-config", "arc-runtime"],
  "control-client": ["arc-config", "arc-llm", "arc-mcp", "arc-runtime", "contracts"],
  "control-api": [
    "arc-a2a",
    "arc-config",
    "arc-db",
    "arc-llm",
    "arc-mcp",
    "arc-runtime",
    "cedar",
    "contracts",
    "telemetry"
  ],
  console: ["contracts"],
  manual: [],
  box: ["arc-llm", "arc-runtime"],
  installer: ["arc-config", "arc-mcp"],
  "temporal-access": ["arc-config", "arc-runtime"],
  operator: ["arc-runtime", "temporal-access"],
  // Reads a pack with the API's own code (its ./authoring), so what it accepts the platform accepts.
  // The same for a tool: it starts one with the installer's arguments and calls it with the workers' client.
  author: ["arc-config", "arc-llm", "arc-mcp", "arc-runtime", "control-api"],
  worker: [
    "arc-a2a",
    "arc-config",
    "arc-db",
    "arc-llm",
    "arc-mcp",
    "arc-runtime",
    "contracts",
    "control-api",
    "control-client",
    "telemetry"
  ],
  "refund-example": ["arc-llm", "arc-runtime", "control-client", "telemetry"],
  "dependencies-example": ["arc-config", "arc-llm", "arc-mcp"],
  "patterns-example": ["arc-llm"],
  "revenue-example": ["arc-llm"],
  "staff-example": ["arc-config", "arc-db", "arc-llm"],
  "support-example": ["arc-config", "arc-db", "arc-llm"],
  "triage-example": ["arc-config", "arc-llm", "arc-mcp", "arc-runtime", "control-client", "telemetry"],
  "supply-example": [],
  "travel-example": []
}

type Graph = Record<string, readonly string[]>

/** What breaks the table: a package it does not list, a dependency it does not give, a cycle. */
export const violations = (graph: Graph, allowed: Graph): string[] => {
  const found: string[] = []
  for (const [name, deps] of Object.entries(graph)) {
    const may = allowed[name]
    if (may === undefined) {
      found.push(`${name} is not in the table`)
      continue
    }
    for (const d of deps) if (!may.includes(d)) found.push(`${name} may not depend on ${d}`)
  }
  for (const name of Object.keys(allowed)) {
    if (!(name in graph)) found.push(`${name} is in the table but not in the repository`)
  }
  const visiting = new Set<string>()
  const done = new Set<string>()
  const visit = (n: string, path: string[]) => {
    if (done.has(n)) return
    if (visiting.has(n)) return void found.push(`cycle: ${[...path, n].join(" -> ")}`)
    visiting.add(n)
    for (const d of graph[n] ?? []) visit(d, [...path, n])
    visiting.delete(n)
    done.add(n)
  }
  for (const n of Object.keys(graph)) visit(n, [])
  return found
}

const workspace = () => {
  const graph: Record<string, string[]> = {}
  const dirs: string[] = []
  for (const group of ["packages", "apps", "agents/examples"]) {
    for (const d of readdirSync(join(root, group))) {
      const dir = join(root, group, d)
      if (statSync(dir).isDirectory() && statSync(join(dir, "package.json"), { throwIfNoEntry: false })) dirs.push(dir)
    }
  }
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      name: string
      dependencies?: Record<string, string>
    }
    graph[pkg.name.replace("@agent-platform/", "")] = Object.keys(pkg.dependencies ?? {})
      .filter((n) => n.startsWith("@agent-platform/")).map((n) => n.replace("@agent-platform/", ""))
  }
  return { graph, dirs }
}

describe("the layering of the packages", () => {
  it("is what the table says", () => {
    expect(violations(workspace().graph, ALLOWED)).toEqual([])
  })

  it("fails on a dependency the table does not give, a package it does not know, and a cycle", () => {
    expect(
      violations(
        { contracts: ["arc-runtime"], "arc-runtime": ["contracts"] },
        { contracts: [], "arc-runtime": ["contracts"] }
      )
    ).toEqual(["contracts may not depend on arc-runtime", "cycle: contracts -> arc-runtime -> contracts"])
    expect(violations({ newcomer: [] }, { contracts: [] })).toEqual([
      "newcomer is not in the table",
      "contracts is in the table but not in the repository"
    ])
  })

  it("gives 30 s to each test of a package that starts real services", async () => {
    const services = workspace().dirs.filter((dir) =>
      /"@agent-platform\/testing"/.test(readFileSync(join(dir, "package.json"), "utf8"))
    )
    expect(services.length).toBeGreaterThan(10)
    for (const dir of services) {
      const { default: config } = await import(join(dir, "vitest.config.ts")).catch(() => ({ default: undefined }))
      expect(config?.test?.testTimeout, `${dir.replace(root, "")}/vitest.config.ts`).toBe(30_000)
    }
  })

  it("has no package reaching into another's files by path", () => {
    const bad: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        if (f === "node_modules" || f === "dist" || f.startsWith(".")) continue
        const path = join(dir, f)
        if (statSync(path).isDirectory()) walk(path)
        else if (/\.ts$/.test(f) && /from "(\.\.\/)+(packages|apps|agents)\//.test(readFileSync(path, "utf8"))) {
          bad.push(path.replace(root, ""))
        }
      }
    }
    for (const dir of workspace().dirs) walk(dir)
    expect(bad).toEqual([])
  })
})
