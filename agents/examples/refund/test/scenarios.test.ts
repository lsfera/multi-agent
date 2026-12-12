// DRAFT acceptance scenarios for docs/use-case-01.md. Needs a running Temporal (TEMPORAL_ADDRESS, default localhost:7233).
import { describe, it, expect, afterEach } from "vitest";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createActivities } from "../src/activities";
import { validatePolicies } from "../src/cedar-policy";
import { createMocks, defaultFaults, type Faults } from "../src/mocks";
import type { RefundResult } from "../src/types";

const address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233";
const workflowsPath = fileURLToPath(new URL("../src/workflow.ts", import.meta.url));

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0)) await c(); });

async function setup(overrides: Partial<Faults> = {}) {
  const connection = await Connection.connect({ address });
  const client = new Client({ connection });
  const faults = { ...defaultFaults(), ...overrides };
  const mocks = createMocks(client, faults);
  const taskQueue = `refund-${randomUUID()}`;
  const nc = await NativeConnection.connect({ address });
  const startWorker = async () => {
    const worker = await Worker.create({
      connection: nc, taskQueue, workflowsPath, activities: createActivities(mocks.ports),
    });
    const running = worker.run();
    return { stop: async () => { worker.shutdown(); await running; } };
  };
  let w = await startWorker();
  cleanups.push(async () => { await w.stop().catch(() => undefined); await nc.close(); await connection.close(); });
  const start = (input: Partial<{ approvalTimeoutMs: number; maxSteps: number }> = {}) =>
    client.workflow.start("refundWorkflow", {
      taskQueue, workflowId: `run-${randomUUID()}`,
      args: [{ orderId: "order-123", approvalTimeoutMs: 5000, maxSteps: 6, ...input }],
    });
  return {
    faults, mocks, start, client,
    restartWorker: async () => { await w.stop(); w = await startWorker(); },
  };
}
const result = (h: { result(): Promise<unknown> }) => h.result() as Promise<RefundResult>;

describe("use case 01: refund agent", () => {
  it("0 policy files validate against the schema", () => { validatePolicies(); });

  it("1 happy path: approved, one refund, audit trail", async () => {
    const t = await setup();
    const r = await result(await t.start());
    expect(r.status).toBe("refunded");
    expect(t.mocks.state.refunds.size).toBe(1);
    expect(t.mocks.state.audit.map((a) => a.step)).toContain("approval.granted");
  }, 30_000);

  it("2 approval rejected: no refund", async () => {
    const t = await setup({ approval: "reject" });
    expect((await result(await t.start())).status).toBe("rejected");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("3 approval never answers: timeout, no refund", async () => {
    const t = await setup({ approval: "never" });
    expect((await result(await t.start({ approvalTimeoutMs: 500 }))).status).toBe("approval_timeout");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("4 policy denies the write tool: no refund", async () => {
    const t = await setup({ orderAmount: 5000 });
    expect((await result(await t.start())).status).toBe("denied");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("5 policy engine unreachable: deny (fail closed)", async () => {
    const t = await setup({ policyDown: true });
    expect((await result(await t.start())).status).toBe("denied");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("6 worker killed during the approval wait: resumes and completes once", async () => {
    const t = await setup({ approval: "never" });
    const h = await t.start();
    await new Promise((r) => setTimeout(r, 1500)); // let the run reach the approval wait
    await t.restartWorker();
    await h.signal("approval", { approved: true, approver: "mock-approver" });
    expect((await result(h)).status).toBe("refunded");
    expect(t.mocks.state.refunds.size).toBe(1);
  }, 40_000);

  it("7 crash after payment succeeded but before the step was recorded: one refund", async () => {
    const t = await setup({ loseResponseTimes: 1 });
    expect((await result(await t.start())).status).toBe("refunded");
    expect(t.mocks.state.refunds.size).toBe(1);
  }, 30_000);

  it("8 payment times out after success twice: retry returns the original result, one refund", async () => {
    const t = await setup({ loseResponseTimes: 2 });
    expect((await result(await t.start())).status).toBe("refunded");
    expect(t.mocks.state.refunds.size).toBe(1);
  }, 30_000);

  it("9 payments API down: bounded retries, escalated to a human queue", async () => {
    const t = await setup({ paymentsDown: true });
    expect((await result(await t.start())).status).toBe("escalated");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("10 model unavailable: run is parked", async () => {
    const t = await setup({ modelDown: true });
    expect((await result(await t.start())).status).toBe("parked");
  }, 30_000);

  it("11 runaway loop: step limit ends the run", async () => {
    const t = await setup({ runawayModel: true });
    expect((await result(await t.start({ maxSteps: 4 }))).status).toBe("step_limit");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);

  it("12 kill switch during the wait: cancelled, no refund", async () => {
    const t = await setup({ approval: "never" });
    const h = await t.start();
    await new Promise((r) => setTimeout(r, 1500));
    await h.signal("kill");
    expect((await result(h)).status).toBe("cancelled");
    expect(t.mocks.state.refunds.size).toBe(0);
  }, 30_000);
});
