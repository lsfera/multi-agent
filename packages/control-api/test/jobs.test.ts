import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import { CedarLive } from "@agent-platform/cedar";
import { isAllowed as isAllowedEffect } from "../src/authz";
import { createApp, decodeJob, DevAuthenticator, demoUsers, loadJobs, MemoryStore, RecordingController, seedDemo, type Job } from "../src/index";

const job = (over: Record<string, unknown> = {}) => ({
  id: "refund-nightly", tenant: "acme", name: "Nightly refund check", agentId: "refund-agent", input: { orderId: "order-1" }, manual: true,
  schedule: { cron: "0 2 * * *", timezone: "Europe/Rome", overlap: "skip" }, ...over,
});
const ok = (raw: unknown) => Effect.runPromise(Effect.result(decodeJob(raw))).then((r) => r._tag === "Success");

describe("job definitions", () => {
  it("accepts a cron schedule with a timezone and an interval schedule", async () => {
    expect(await ok(job())).toBe(true);
    expect(await ok(job({ schedule: { every: "15m", overlap: "buffer_one" } }))).toBe(true);
    expect(await ok(job({ schedule: undefined }))).toBe(true); // manual only
  });

  it.each([
    ["both cron and every", { schedule: { cron: "0 2 * * *", every: "1h", timezone: "UTC", overlap: "skip" } }],
    ["neither cron nor every", { schedule: { timezone: "UTC", overlap: "skip" } }],
    ["cron without a timezone", { schedule: { cron: "0 2 * * *", overlap: "skip" } }],
    ["an unknown timezone", { schedule: { cron: "0 2 * * *", timezone: "Mars/Olympus", overlap: "skip" } }],
    ["a cron with the wrong number of fields", { schedule: { cron: "0 2 * *", timezone: "UTC", overlap: "skip" } }],
    ["a zero interval", { schedule: { every: "0m", overlap: "skip" } }],
    ["no overlap policy", { schedule: { every: "1h" } }],
    ["a bad id", { id: "Bad Id" }],
    ["structured input", { input: { nested: { a: 1 } } }],
    ["no explicit manual flag", { manual: undefined }],
  ])("rejects %s", async (_, over) => {
    expect(await ok(job(over))).toBe(false);
  });

  it("loads *.job.json files and refuses a bad or duplicate file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jobs-"));
    await writeFile(join(dir, "a.job.json"), JSON.stringify(job()));
    await writeFile(join(dir, "ignored.txt"), "not a job");
    expect((await Effect.runPromise(loadJobs(dir))).map((j) => j.id)).toEqual(["refund-nightly"]);
    await writeFile(join(dir, "b.job.json"), JSON.stringify(job({ name: "copy" })));
    expect((await Effect.runPromise(Effect.result(loadJobs(dir))))._tag).toBe("Failure");
    const bad = await mkdtemp(join(tmpdir(), "jobs-"));
    await writeFile(join(bad, "x.job.json"), JSON.stringify(job({ manual: "yes" })));
    expect((await Effect.runPromise(Effect.result(loadJobs(bad))))._tag).toBe("Failure");
  });
});

function setup(jobs: Job[]) {
  const store = new MemoryStore();
  seedDemo(store);
  const devAuth = new DevAuthenticator("test-secret", demoUsers);
  const controller = new RecordingController();
  const app = createApp({ store, auth: devAuth, devAuth, controller, jobs });
  const as = (userId: string) => ({ authorization: `Bearer ${devAuth.issue(userId)}`, "content-type": "application/json" });
  return { app, store, controller, as };
}
const decoded = async (raw: unknown) => Effect.runPromise(decodeJob(raw));
let t: ReturnType<typeof setup>;
beforeEach(async () => { t = setup([await decoded(job()), await decoded(job({ id: "manual-only", name: "Manual", schedule: undefined })), await decoded(job({ id: "sched-only", name: "S", manual: false })), await decoded(job({ id: "other-tenant", tenant: "globex" }))]); });

describe("jobs API", () => {
  it("lists a tenant's jobs with schedule state, only for operators and tenant admins", async () => {
    t.controller.states["refund-nightly"] = { paused: false, nextRuns: ["2026-12-13T01:00:00.000Z"] };
    const list = await (await t.app.request("/api/jobs", { headers: t.as("bob") })).json();
    expect(list.map((j: { id: string }) => j.id)).toEqual(["refund-nightly", "manual-only", "sched-only"]);
    expect(list[0].schedule).toMatchObject({ cron: "0 2 * * *", timezone: "Europe/Rome", overlap: "skip", paused: false, nextRuns: ["2026-12-13T01:00:00.000Z"] });
    expect((await (await t.app.request("/api/jobs", { headers: t.as("carol") })).json()).length).toBe(3);
    expect(await (await t.app.request("/api/jobs", { headers: t.as("alice") })).json()).toEqual([]); // approvers do not see jobs
    expect((await t.app.request("/api/jobs")).status).toBe(401);
  });

  it("starts a manual run as the human, so they cannot approve their own run", async () => {
    const res = await t.app.request("/api/jobs/refund-nightly/run", { method: "POST", headers: t.as("bob") });
    expect(res.status).toBe(200);
    const { runId } = await res.json();
    expect(t.controller.started).toEqual([{ runId, agentId: "refund-agent", tenant: "acme", requester: "bob", input: { orderId: "order-1" } }]);
    expect((await t.store.listAudit(runId).pipe(Effect.runPromise)).map((a) => a.step)).toEqual(["job.started"]);
  });

  it("refuses: approvers, other tenants, scheduled-only jobs, unregistered agents", async () => {
    const run = (id: string, as: string) => t.app.request(`/api/jobs/${id}/run`, { method: "POST", headers: t.as(as) });
    expect((await run("refund-nightly", "alice")).status).toBe(403);
    expect((await run("other-tenant", "bob")).status).toBe(404);
    expect((await run("refund-nightly", "zed")).status).toBe(404);
    expect((await run("sched-only", "bob")).status).toBe(409);
    t.store.agents = [];
    expect((await run("refund-nightly", "bob")).status).toBe(409);
    expect(t.controller.started).toEqual([]);
  });

  it("pauses and resumes a schedule; a job without one cannot be paused", async () => {
    const pause = (id: string, as: string, paused: boolean) => t.app.request(`/api/jobs/${id}/pause`, { method: "POST", headers: t.as(as), body: JSON.stringify({ paused }) });
    expect((await pause("refund-nightly", "bob", true)).status).toBe(200);
    expect(t.controller.paused.get("refund-nightly")).toBe(true);
    expect((await pause("refund-nightly", "carol", false)).status).toBe(200);
    expect(t.controller.paused.get("refund-nightly")).toBe(false);
    expect((await pause("refund-nightly", "alice", true)).status).toBe(403);
    expect((await pause("manual-only", "bob", true)).status).toBe(409);
    expect((await t.app.request("/api/jobs/refund-nightly/pause", { method: "POST", headers: t.as("bob"), body: "{}" })).status).toBe(400);
  });
});

describe("Cedar: job actions", () => {
  const isAllowed = (...a: Parameters<typeof isAllowedEffect>) => Effect.runPromise(isAllowedEffect(...a).pipe(Effect.provide(CedarLive)));
  const res = { type: "Job" as const, id: "j", tenant: "acme" };
  const user = (id: string) => demoUsers.find((u) => u.id === id)!;
  it.each(["jobs/read", "jobs/run", "jobs/pause"] as const)("%s: operators and tenant admins of the tenant only", async (action) => {
    expect(await isAllowed(user("bob"), action, res)).toBe(true);
    expect(await isAllowed(user("carol"), action, res)).toBe(true);
    expect(await isAllowed(user("alice"), action, res)).toBe(false);
    expect(await isAllowed(user("zed"), action, res)).toBe(false);
  });
});
