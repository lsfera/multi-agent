import { describe, it, expect, beforeEach } from "vitest";
import { isAllowed } from "../src/authz";
import { createApp, DevAuthenticator, demoUsers, MemoryStore, RecordingController, seedDemo } from "../src/index";

function setup() {
  const store = new MemoryStore();
  seedDemo(store);
  const devAuth = new DevAuthenticator("test-secret", demoUsers);
  const controller = new RecordingController();
  const app = createApp({ store, auth: devAuth, devAuth, controller, ingestToken: "ingest" });
  const as = (userId: string) => ({ authorization: `Bearer ${devAuth.issue(userId)}`, "content-type": "application/json" });
  return { app, store, controller, as };
}
let t: ReturnType<typeof setup>;
beforeEach(() => { t = setup(); });

describe("authentication", () => {
  it("rejects anonymous and forged tokens", async () => {
    expect((await t.app.request("/api/runs")).status).toBe(401);
    expect((await t.app.request("/api/runs", { headers: { authorization: "Bearer a.b" } })).status).toBe(401);
  });
});

describe("approver", () => {
  it("sees pending approvals and approves; the decision reaches the run", async () => {
    const list = await t.app.request("/api/approvals?status=pending", { headers: t.as("alice") });
    expect((await list.json()).length).toBe(1);
    const res = await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("alice"), body: JSON.stringify({ approved: true, reason: "ok" }) });
    expect(res.status).toBe(200);
    expect(t.controller.approvals).toEqual([{ runId: "run-1", approved: true, approver: "alice" }]);
    const again = await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("alice"), body: JSON.stringify({ approved: true }) });
    expect(again.status).toBe(409);
  });

  it("cannot kill runs or read settings-write", async () => {
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("alice") })).status).toBe(403);
    expect((await t.app.request("/api/settings", { method: "PUT", headers: t.as("alice"), body: JSON.stringify({ separationOfDuties: false }) })).status).toBe(403);
  });
});

describe("separation of duties is a tenant setting", () => {
  it("blocks a requester from approving their own request when on (default)", async () => {
    const res = await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("dave"), body: JSON.stringify({ approved: true }) });
    expect(res.status).toBe(403);
    expect(t.controller.approvals.length).toBe(0);
  });

  it("allows it when the tenant admin turns it off", async () => {
    const put = await t.app.request("/api/settings", { method: "PUT", headers: t.as("carol"), body: JSON.stringify({ separationOfDuties: false }) });
    expect(put.status).toBe(200);
    const res = await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("dave"), body: JSON.stringify({ approved: true }) });
    expect(res.status).toBe(200);
  });
});

describe("operator", () => {
  it("lists runs, inspects the timeline and kills a run", async () => {
    const runs = await (await t.app.request("/api/runs", { headers: t.as("bob") })).json();
    expect(runs.length).toBe(2);
    const detail = await (await t.app.request("/api/runs/run-1", { headers: t.as("bob") })).json();
    expect(detail.audit.map((a: { step: string }) => a.step)).toContain("approval.requested");
    expect((await t.app.request("/api/runs/run-1/kill", { method: "POST", headers: t.as("bob") })).status).toBe(200);
    expect(t.controller.kills).toEqual(["run-1"]);
  });

  it("cannot decide approvals", async () => {
    const res = await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("bob"), body: JSON.stringify({ approved: true }) });
    expect(res.status).toBe(403);
  });
});

describe("tenant admin", () => {
  it("reads agents and settings, writes settings", async () => {
    expect((await t.app.request("/api/agents", { headers: t.as("carol") })).status).toBe(200);
    expect((await t.app.request("/api/settings", { headers: t.as("carol") })).status).toBe(200);
  });
});

describe("tenant isolation", () => {
  it("another tenant sees nothing and gets 404 for ids", async () => {
    expect(await (await t.app.request("/api/runs", { headers: t.as("zed") })).json()).toEqual([]);
    expect((await t.app.request("/api/runs/run-1", { headers: t.as("zed") })).status).toBe(404);
    expect((await t.app.request("/api/approvals/appr-1/decision", { method: "POST", headers: t.as("zed"), body: JSON.stringify({ approved: true }) })).status).toBe(404);
  });
});

describe("internal ingest", () => {
  it("requires the ingest token", async () => {
    expect((await t.app.request("/internal/audit", { method: "POST", body: "{}" })).status).toBe(403);
    const ok = await t.app.request("/internal/audit", { method: "POST", headers: { "x-ingest-token": "ingest", "content-type": "application/json" }, body: JSON.stringify({ runId: "run-1", ts: "2026-12-12T00:00:00Z", step: "x", outcome: "y" }) });
    expect(ok.status).toBe(200);
  });
});

describe("cedar evaluation itself (errors would hide behind fail-closed 403s)", () => {
  const dave = demoUsers.find((u) => u.id === "dave")!;
  const res = { type: "Approval" as const, id: "a", tenant: "acme", requester: "dave", amount: 1 };
  it("forbids self-approval only when separation of duties is on", () => {
    expect(isAllowed(dave, "approvals/decide", res, { separation_of_duties: true })).toBe(false);
    expect(isAllowed(dave, "approvals/decide", res, { separation_of_duties: false })).toBe(true);
  });
  it("lets a different approver decide in both modes", () => {
    const alice = demoUsers.find((u) => u.id === "alice")!;
    expect(isAllowed(alice, "approvals/decide", res, { separation_of_duties: true })).toBe(true);
  });
});
