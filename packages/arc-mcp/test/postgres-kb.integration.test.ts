// The installed server, as a worker uses it. Needs `pnpm mcp-catalog install postgres-kb`; set MCP_KB_URL to run, with
// MCP_OIDC_ISSUER and the client secrets of acme and globex (see docs/mcp.md).
import { envSecrets, staticSecrets } from "@agent-platform/arc-config"
import {
  AgentRegistry,
  CedarPolicyLive,
  core,
  type Policy,
  type Recorder,
  RecordNone,
  Registry
} from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { catalogRoot, connectionFor, loadEntry, mcpCatalog } from "../src"

const url = process.env.MCP_KB_URL

describe.skipIf(!url)("the installed Postgres knowledge base", () => {
  it("refuses a caller without a token, and another tenant's token", async () => {
    const attempt = (tenant?: string) =>
      Effect.runPromise(
        Effect.scoped(Effect.gen(function*() {
          const loaded = yield* loadEntry(catalogRoot, "postgres-kb")
          const connection = tenant
            ? yield* connectionFor(loaded, tenant, { url })
            : { transport: "http" as const, url: url! }
          yield* mcpCatalog({
            manifest: loaded.manifest,
            connections: { acme: connection },
            secrets: tenant ? envSecrets() : staticSecrets({})
          })
        })).pipe(Effect.as("connected"), Effect.catch((e) => Effect.succeed(e.message)))
      )
    expect(await attempt()).toMatch(/cannot connect/)
    expect(await attempt("globex")).toMatch(/cannot connect/)
    expect(await attempt("acme")).toBe("connected")
  })

  it("answers a search that Cedar allows", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const loaded = yield* loadEntry(catalogRoot, "postgres-kb")
      const catalog = yield* mcpCatalog({
        manifest: loaded.manifest,
        connections: { acme: yield* connectionFor(loaded, "acme", { url }) },
        secrets: envSecrets()
      })
      const registry = new AgentRegistry().register(
        {
          id: "kb-agent",
          name: "kb",
          description: "",
          riskTier: "standard",
          tools: [catalog["kb.search"]!.descriptor],
          limits: { maxSteps: 2, approvalTimeoutMs: 1000 }
        },
        { "kb.search": catalog["kb.search"]!.impl }
      )
      const call: Effect.Effect<Record<string, unknown>, unknown, Registry | Policy | Recorder> = core.callTool({
        agentId: "kb-agent",
        tool: "kb.search",
        args: { query: "charged twice on my invoice" },
        runId: "r",
        tenant: "acme",
        idempotencyKey: "r:0:kb.search",
        approved: false,
        budgetRemainingPct: 100
      })
      return yield* call.pipe(
        Effect.provide(Layer.mergeAll(Layer.succeed(Registry, registry), CedarPolicyLive, RecordNone))
      )
    })))
    expect(result).toEqual({ articles: [{ articleId: "KB-1", title: "Billing FAQ" }] })
  })
})
