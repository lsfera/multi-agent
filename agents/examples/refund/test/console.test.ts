// Use case 01 end to end through the control API: a person decides, the real workflow signal arrives.
// Needs a running Temporal (TEMPORAL_ADDRESS, default localhost:7233).
import { describe, it, expect, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createApp, createTemporalController, DevAuthenticator, demoUsers, MemoryStore } from "@agent-platform/control-api";
import { createActivities } from "../src/activities";
import { consolePorts } from "../src/console-approvals";
import { createMocks, defaultFaults } from "../src/mocks";
import type { RefundResult } from "../src/types";

const address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
const workflowsPath = fileURLToPath(new URL("../src/workflow.ts", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function setup(requester: string) {
  const connection = await Connection.connect({ address });
  const client = new Client({ connection });
  const store = new MemoryStore();
  const devAuth = new DevAuthenticator("test-secret", demoUsers);
  const app = createApp({ store, auth: devAuth, devAuth, controller: await createTemporalController(address) });
  const mocks = createMocks(client, defaultFaults());
  const ports = consolePorts(mocks.ports, store, { tenant: "acme", requester });
  const nc = await NativeConnection.connect({ address });
  const taskQueue = `console-${randomUUID()}`;
  const worker = await Worker.create({ connection: nc, taskQueue, workflowsPath, activities: createActivities(ports) });
  const running = worker.run();
  cleanups.push(async () => { worker.shutdown(); await running; await nc.close(); await connection.close(); });
  const as = (id: string) => ({ authorization: `Bearer ${devAuth.issue(id)}`, "content-type": "application/json" });
  const start = () => client.workflow.start("refundWorkflow", {
    taskQueue, workflowId: `run-${randomUUID()}`, args: [{ orderId: "order-123", approvalTimeoutMs: 20_000, maxSteps: 6 }],
  });
  const waitForPending = async () => {
    for (let i = 0; i < 100; i++) {
      const pending = await store.listApprovals("acme", "pending");
      if (pending[0]) return pending[0];
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error("approval never appeared");
  };
  return { app, store, as, start, waitForPending, mocks };
}

describe("use case 01 through the console API", () => {
  it("13 a person approves in the console and the refund completes once", async () => {
    const t = await setup("dave");
    const handle = await t.start();
    const approval = await t.waitForPending();
    const res = await t.app.request(`/api/approvals/${approval.id}/decision`, { method: "POST", headers: t.as("alice"), body: JSON.stringify({ approved: true, reason: "ok" }) });
    expect(res.status).toBe(200);
    expect(((await handle.result()) as RefundResult).status).toBe("refunded");
    expect(t.mocks.state.refunds.size).toBe(1);
    const audit = await t.store.listAudit(handle.workflowId);
    expect(audit.map((a) => `${a.step}:${a.outcome}`)).toContain("approval.decided:approved by alice");
  }, 40_000);

  it("14 the requester cannot approve their own request while separation of duties is on", async () => {
    const t = await setup("dave");
    const handle = await t.start();
    const approval = await t.waitForPending();
    const own = await t.app.request(`/api/approvals/${approval.id}/decision`, { method: "POST", headers: t.as("dave"), body: JSON.stringify({ approved: true }) });
    expect(own.status).toBe(403);
    expect(t.mocks.state.refunds.size).toBe(0);
    const other = await t.app.request(`/api/approvals/${approval.id}/decision`, { method: "POST", headers: t.as("alice"), body: JSON.stringify({ approved: false }) });
    expect(other.status).toBe(200);
    expect(((await handle.result()) as RefundResult).status).toBe("rejected");
  }, 40_000);

  it("15 an operator kills a waiting run from the console", async () => {
    const t = await setup("dave");
    const handle = await t.start();
    await t.waitForPending();
    const res = await t.app.request(`/api/runs/${handle.workflowId}/kill`, { method: "POST", headers: t.as("bob") });
    expect(res.status).toBe(200);
    expect(((await handle.result()) as RefundResult).status).toBe("cancelled");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 40_000);
});
