// Use case 01 end to end through the control API: a person decides, the real workflow signal arrives.
// Against a real Temporal server, started by the harness.
import {
  createApp,
  createTemporalController,
  demoUsers,
  DevAuthenticator,
  MemoryStore,
  registerAgent,
  runId,
  type Store,
  storeReporterLayer,
  tenantId
} from "@agent-platform/control-api"
import { Effect } from "effect"
import { afterEach, describe, expect, it } from "vitest"
import { refundAgent } from "../src/declaration"
import { createMocks, defaultFaults } from "../src/mocks"
import { address, result, startRuntime } from "./harness"

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

async function setup() {
  const store = new MemoryStore()
  await Effect.runPromise(registerAgent(store, "acme", refundAgent))
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const app = createApp({ store, auth: devAuth, devAuth, controller: await createTemporalController(address) })
  let mocks!: ReturnType<typeof createMocks>
  const rt = await startRuntime((client) => {
    mocks = createMocks(client, defaultFaults())
    // The console path: runs, audit and approvals go to the control API; no mock approver is attached.
    return { services: mocks.services, brain: mocks.brain, policy: mocks.policy, reporter: storeReporterLayer(store) }
  })
  cleanups.push(rt.close)
  const as = (id: string) => ({
    authorization: `Bearer ${devAuth.issue(id, Date.now())}`,
    "content-type": "application/json"
  })
  const waitForPending = async () => {
    for (let i = 0; i < 100; i++) {
      const pending = await Effect.runPromise(store.listApprovals(tenantId("acme"), "pending"))
      if (pending[0]) return pending[0]
      await new Promise((r) => setTimeout(r, 100))
    }
    throw new Error("approval never appeared")
  }
  return { app, store, as, start: () => rt.start({ approvalTimeoutMs: 20_000 }), waitForPending, mocks }
}
const decide = (t: Awaited<ReturnType<typeof setup>>, id: string, user: string, approved: boolean) =>
  t.app.request(`/api/approvals/${id}/decision`, {
    method: "POST",
    headers: t.as(user),
    body: JSON.stringify({ approved })
  })

describe("use case 01 through the console API", () => {
  it("13 a person approves in the console and the refund completes once", async () => {
    const t = await setup()
    const handle = await t.start()
    const approval = await t.waitForPending()
    expect((await decide(t, approval.id, "alice", true)).status).toBe(200)
    const r = await result(handle)
    expect(r.status).toBe("succeeded")
    expect(t.mocks.state.refunds.size).toBe(1)
    const audit = await Effect.runPromise(t.store.listAudit(runId(handle.workflowId)))
    expect(audit.map((a) => `${a.step}:${a.outcome}`)).toContain("approval.decided:approved by alice")
    expect((await Effect.runPromise(t.store.getRun(runId(handle.workflowId))))?.status).toBe("succeeded")
  }, 40_000)

  it("14 the requester cannot approve their own request while separation of duties is on", async () => {
    const t = await setup()
    const handle = await t.start()
    const approval = await t.waitForPending()
    expect((await decide(t, approval.id, "dave", true)).status).toBe(403)
    expect(t.mocks.state.refunds.size).toBe(0)
    expect((await decide(t, approval.id, "alice", false)).status).toBe(200)
    expect((await result(handle)).status).toBe("rejected")
  }, 40_000)

  it("15 an operator kills a waiting run from the console", async () => {
    const t = await setup()
    const handle = await t.start()
    await t.waitForPending()
    const res = await t.app.request(`/api/runs/${handle.workflowId}/kill`, { method: "POST", headers: t.as("bob") })
    expect(res.status).toBe(200)
    expect((await result(handle)).status).toBe("cancelled")
    expect(t.mocks.state.refunds.size).toBe(0)
  }, 40_000)

  it(
    "16 the console shows what the declaration says: approval card and agent tools come from tool metadata",
    async () => {
      const t = await setup()
      const handle = await t.start()
      const approval = await t.waitForPending()
      expect(approval.tool).toBe("payments.refund")
      expect(approval.toolDescription).toBe("Refund an order payment")
      expect(approval.summary).toEqual({ orderId: "order-123", amount: 120, reason: "damaged item" })
      const agents = await (await t.app.request("/api/agents", { headers: t.as("carol") })).json()
      expect(agents[0].tools.map((x: { name: string }) => x.name)).toEqual(["orders.get", "payments.refund"])
      await decide(t, approval.id, "alice", false)
      await result(handle)
    },
    40_000
  )
})
