import { Hono } from "hono";
import type { Context } from "hono";
import type { Authenticator, DevAuthenticator } from "./auth";
import { isAllowed, type ConsoleAction, type ResourceRef } from "./authz";
import type { RunController } from "./controller";
import type { Store } from "./store";
import type { Approval, AuditEntry, Run, TenantSettings, User } from "./types";

export interface Deps {
  store: Store;
  auth: Authenticator;
  controller: RunController;
  /** Present only in dev: enables POST /auth/dev-login. */
  devAuth?: DevAuthenticator;
  /** Shared secret for the internal ingest endpoints used by the platform's own services. */
  ingestToken?: string;
}

type Env = { Variables: { user: User } };

export function createApp(deps: Deps) {
  const { store, auth, controller } = deps;
  const app = new Hono<Env>();

  if (deps.devAuth) {
    const dev = deps.devAuth;
    app.get("/auth/dev-users", (c) => c.json(dev.listUsers()));
    app.post("/auth/dev-login", async (c) => {
      const { userId } = await c.req.json<{ userId: string }>();
      const token = dev.issue(userId);
      return token ? c.json({ token }) : c.json({ error: "unknown user" }, 401);
    });
  }

  // Internal ingest: the platform's own services report runs, approvals and audit entries. Not for the console.
  const ingest = new Hono();
  ingest.use("*", async (c, next) => {
    if (!deps.ingestToken || c.req.header("x-ingest-token") !== deps.ingestToken) return c.json({ error: "forbidden" }, 403);
    await next();
  });
  ingest.post("/runs", async (c) => { await store.upsertRun(await c.req.json<Run>()); return c.json({ ok: true }); });
  ingest.post("/audit", async (c) => { await store.appendAudit(await c.req.json<AuditEntry>()); return c.json({ ok: true }); });
  ingest.post("/approvals", async (c) => {
    const a = await c.req.json<Approval>();
    if (!(await store.getApproval(a.id))) await store.upsertApproval(a); // retries must not reopen a decided approval
    return c.json({ ok: true });
  });
  app.route("/internal", ingest);

  // Everything below needs a user; every route asks Cedar. Deny by default.
  const api = new Hono<Env>();
  api.use("*", async (c, next) => {
    const user = auth.authenticate(c.req.header("authorization"));
    if (!user) return c.json({ error: "unauthenticated" }, 401);
    c.set("user", user);
    await next();
  });

  const guard = (c: Context<Env>, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) => {
    try { return isAllowed(c.get("user"), action, resource, ctx); } catch { return false; } // fail closed
  };
  const forbidden = (c: Context<Env>) => c.json({ error: "forbidden" }, 403);

  api.get("/me", async (c) => {
    const user = c.get("user");
    return c.json({ user, settings: await store.getSettings(user.tenant) });
  });

  api.get("/runs", async (c) => {
    const user = c.get("user");
    const runs = await store.listRuns(user.tenant);
    return c.json(runs.filter((r) => guard(c, "runs/read", { type: "Run", id: r.id, tenant: r.tenant })));
  });

  api.get("/runs/:id", async (c) => {
    const run = await store.getRun(c.req.param("id"));
    if (!run || run.tenant !== c.get("user").tenant) return c.json({ error: "not found" }, 404); // no cross-tenant existence leak
    if (!guard(c, "runs/read", { type: "Run", id: run.id, tenant: run.tenant })) return forbidden(c);
    return c.json({ run, audit: await store.listAudit(run.id) });
  });

  api.post("/runs/:id/kill", async (c) => {
    const run = await store.getRun(c.req.param("id"));
    if (!run || run.tenant !== c.get("user").tenant) return c.json({ error: "not found" }, 404);
    if (!guard(c, "runs/kill", { type: "Run", id: run.id, tenant: run.tenant })) return forbidden(c);
    await controller.kill(run.id);
    await store.appendAudit({ runId: run.id, ts: new Date().toISOString(), step: "kill", outcome: `requested by ${c.get("user").id}` });
    return c.json({ ok: true });
  });

  api.get("/approvals", async (c) => {
    const user = c.get("user");
    const status = c.req.query("status") as Approval["status"] | undefined;
    const list = await store.listApprovals(user.tenant, status);
    return c.json(list.filter((a) => guard(c, "approvals/read", { type: "Approval", id: a.id, tenant: a.tenant, requester: a.requester, amount: a.amount })));
  });

  api.post("/approvals/:id/decision", async (c) => {
    const user = c.get("user");
    const approval = await store.getApproval(c.req.param("id"));
    if (!approval || approval.tenant !== user.tenant) return c.json({ error: "not found" }, 404);
    if (approval.status !== "pending") return c.json({ error: "already decided" }, 409);
    const settings = await store.getSettings(user.tenant);
    const resource: ResourceRef = { type: "Approval", id: approval.id, tenant: approval.tenant, requester: approval.requester, amount: approval.amount };
    if (!guard(c, "approvals/decide", resource, { separation_of_duties: settings.separationOfDuties })) return forbidden(c);
    const { approved, reason } = await c.req.json<{ approved: boolean; reason?: string }>();
    const decided: Approval = {
      ...approval, status: approved ? "approved" : "rejected",
      decidedBy: user.id, decidedAt: new Date().toISOString(), reason,
    };
    await store.upsertApproval(decided);
    await store.appendAudit({ runId: approval.runId, ts: decided.decidedAt!, step: "approval.decided", outcome: `${decided.status} by ${user.id}` });
    await controller.deliverApproval(approval.runId, { approved, approver: user.id });
    return c.json(decided);
  });

  api.get("/agents", async (c) => {
    const user = c.get("user");
    if (!guard(c, "agents/read", { type: "Settings", id: user.tenant, tenant: user.tenant })) return forbidden(c);
    return c.json(await store.listAgents(user.tenant));
  });

  api.get("/settings", async (c) => {
    const user = c.get("user");
    if (!guard(c, "settings/read", { type: "Settings", id: user.tenant, tenant: user.tenant })) return forbidden(c);
    return c.json(await store.getSettings(user.tenant));
  });

  api.put("/settings", async (c) => {
    const user = c.get("user");
    if (!guard(c, "settings/write", { type: "Settings", id: user.tenant, tenant: user.tenant })) return forbidden(c);
    const body = await c.req.json<Partial<TenantSettings>>();
    const next: TenantSettings = { tenant: user.tenant, separationOfDuties: Boolean(body.separationOfDuties) };
    await store.putSettings(next);
    await store.appendAudit({ runId: "-", ts: new Date().toISOString(), step: "settings.updated", outcome: `separationOfDuties=${next.separationOfDuties} by ${user.id}` });
    return c.json(next);
  });

  app.route("/api", api);
  return app;
}
