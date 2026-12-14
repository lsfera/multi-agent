// The triage spec with `kb.search` served by the installed MCP server, on a scripted model. Set MCP_KB_URL to run.
import { envSecrets } from "@agent-platform/arc-config"
import { compileSpec, LlmBrain, ModelGateway, scriptedGateway, toolCall } from "@agent-platform/arc-llm"
import { catalogRoot, connectionFor, loadEntry, mcpCatalog, mergeCatalogs } from "@agent-platform/arc-mcp"
import { AgentRegistry, CedarPolicyLive, core, RecordNone, Registry } from "@agent-platform/arc-runtime"
import { Effect, Layer } from "effect"
import { describe, expect, it } from "vitest"
import { triageCatalog } from "../src/catalog"
import { demoServices } from "../src/demo-services"
import { triageSpec } from "../src/spec"

const url = process.env.MCP_KB_URL

describe.skipIf(!url)("triage with the MCP knowledge base", () => {
  it("proposes a search, passes policy and reads real rows", async () => {
    const result = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const spec = yield* triageSpec
      const loaded = yield* loadEntry(catalogRoot, "postgres-kb")
      const served = yield* mcpCatalog({
        manifest: loaded.manifest,
        connections: { acme: yield* connectionFor(loaded, "acme", { url }) },
        secrets: envSecrets()
      })
      const { "kb.search": standIn, ...rest } = triageCatalog(demoServices())
      const catalog = yield* mergeCatalogs(rest, served)
      const { declaration, impls } = yield* compileSpec(spec, catalog)
      const model = scriptedGateway(() => toolCall("kb__search", { query: "duplicate invoice charge" }))
      const layer = Layer.mergeAll(
        RecordNone,
        Layer.succeed(Registry, new AgentRegistry().register(declaration, impls)),
        CedarPolicyLive,
        LlmBrain([spec], catalog).pipe(Layer.provide(Layer.succeed(ModelGateway, model)))
      )
      return yield* Effect.gen(function*() {
        const proposal = yield* core.nextStep({ agentId: spec.id, input: { ticketId: "T-100" }, step: 0, history: [] })
        if (proposal.type !== "tool") return yield* Effect.die("expected a tool proposal")
        return yield* core.callTool({
          agentId: spec.id,
          tool: proposal.tool,
          args: proposal.args,
          runId: "r",
          tenant: "acme",
          idempotencyKey: "r:0:kb.search",
          approved: false,
          budgetRemainingPct: 100
        })
      }).pipe(Effect.provide(layer))
    })))
    expect(result).toEqual({ articles: [{ articleId: "KB-1", title: "Billing FAQ" }] })
  })
})
