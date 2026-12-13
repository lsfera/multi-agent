// The installed server, as a worker uses it. Needs `pnpm mcp-catalog install postgres-kb`; set MCP_KB_URL to run.
import { staticSecrets } from "@agent-platform/arc-config"
import { AgentRegistry, CedarPolicyLive, core, type Policy, Registry } from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { catalogRoot, loadEntry, mcpCatalog } from "../src"

const url = process.env.MCP_KB_URL

describe.skipIf(!url)("the installed Postgres knowledge base", () => {
  it("answers a search that Cedar allows", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const { manifest } = yield* loadEntry(catalogRoot, "postgres-kb")
      const catalog = yield* mcpCatalog({
        manifest,
        connections: { acme: { transport: "http", url: url! } },
        secrets: staticSecrets({})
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
      const call: Effect.Effect<Record<string, unknown>, unknown, Registry | Policy> = core.callTool({
        agentId: "kb-agent",
        tool: "kb.search",
        args: { query: "charged twice on my invoice" },
        runId: "r",
        tenant: "acme",
        idempotencyKey: "r:0:kb.search",
        approved: false,
        budgetRemainingPct: 100
      })
      return yield* call.pipe(Effect.provide(Layer.mergeAll(Layer.succeed(Registry, registry), CedarPolicyLive)))
    })))
    expect(result).toEqual({ articles: [{ articleId: "KB-1", title: "Billing FAQ" }] })
  })
})
