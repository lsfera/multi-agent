import { randomUUID } from "node:crypto";
import { Context, Effect, Layer, Schedule, Schema } from "effect";
import type { Authenticator } from "./auth";
import { Cedar } from "@agent-platform/cedar";
import { ApprovalSchema, AuditEntrySchema, RunSchema } from "@agent-platform/contracts";
import { isAllowed, type ConsoleAction, type ResourceRef } from "./authz";
import type { RunController } from "./controller";
import type { Job } from "./jobs";
import { nowIso } from "./clock";
import { BadRequest, Conflict, Forbidden, NotFound, Unavailable } from "./errors";
import type { Store } from "./store";
import type { Approval, AuditEntry, JobView, Run, TenantSettings, User } from "./types";

// Services are tags; programs below are pure descriptions. The HTTP edge (app.ts) runs them.
export class StoreTag extends Context.Service<StoreTag, Store>()("api/Store") {}
export class AuthTag extends Context.Service<AuthTag, Authenticator>()("api/Auth") {}
export class ControllerTag extends Context.Service<ControllerTag, RunController>()("api/Controller") {}
export class JobsTag extends Context.Service<JobsTag, readonly Job[]>()("api/Jobs") {}
export type ApiServices = StoreTag | AuthTag | ControllerTag | JobsTag | Cedar;

export const apiLayer = <E>(d: { store: Store; auth: Authenticator; controller: RunController; jobs?: readonly Job[]; cedar: Layer.Layer<Cedar, E> }) =>
  Layer.mergeAll(Layer.succeed(StoreTag, d.store), Layer.succeed(AuthTag, d.auth), Layer.succeed(ControllerTag, d.controller), Layer.succeed(JobsTag, d.jobs ?? []), d.cedar);

/** Runs a store call; the port is Effect-native, so failures are already typed as Unavailable. */
const store = <A>(f: (s: Store) => Effect.Effect<A, Unavailable>) => Effect.flatMap(StoreTag, f);

export const authenticate = (header: string | undefined) =>
  Effect.flatMap(AuthTag, (a) => a.authenticate(header));

/** Cedar check. A Cedar error is a denial (fail closed), never a pass. */
const allowed = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  isAllowed(user, action, resource, ctx).pipe(
    // Fail closed, but never silently: a broken policy must be visible, not look like "everyone is forbidden".
    Effect.tapError((e) => Effect.logWarning("cedar evaluation failed, denying").pipe(
      Effect.annotateLogs({ action, userId: user.id, tenant: resource.tenant, cause: String(e) }))),
    Effect.orElseSucceed(() => false),
  );
const require_ = (user: User, action: ConsoleAction, resource: ResourceRef, ctx?: Record<string, boolean>) =>
  Effect.filterOrFail(allowed(user, action, resource, ctx), (ok) => ok, () => new Forbidden());

const runRef = (r: Run): ResourceRef => ({ type: "Run", id: r.id, tenant: r.tenant });
const approvalRef = (a: Approval): ResourceRef => ({ type: "Approval", id: a.id, tenant: a.tenant, requester: a.requester, amount: a.amount });
const jobRef = (j: Job): ResourceRef => ({ type: "Job", id: j.id, tenant: j.tenant });
const settingsRef = (u: User): ResourceRef => ({ type: "Settings", id: u.tenant, tenant: u.tenant });

/** A run in another tenant looks like a run that does not exist. */
const ownRun = (user: User, id: string) =>
  Effect.flatMap(store((s) => s.getRun(id)), (run) =>
    run && run.tenant === user.tenant ? Effect.succeed(run) : Effect.fail(new NotFound()));

const filterAllowed = <T>(items: T[], check: (t: T) => Effect.Effect<boolean, never, Cedar>) =>
  Effect.filter(items, check, { concurrency: 1 });

export const me = (user: User) => Effect.map(store((s) => s.getSettings(user.tenant)), (settings) => ({ user, settings }));

export const listRuns = (user: User) =>
  Effect.flatMap(store((s) => s.listRuns(user.tenant)), (runs) => filterAllowed(runs, (r) => allowed(user, "runs/read", runRef(r))));

export const getRun = (user: User, id: string) => Effect.gen(function* () {
  const run = yield* ownRun(user, id);
  yield* require_(user, "runs/read", runRef(run));
  return { run, audit: yield* store((s) => s.listAudit(run.id)) };
});

export const killRun = Effect.fn("api.killRun")(function* (user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id });
  const run = yield* ownRun(user, id);
  yield* require_(user, "runs/kill", runRef(run));
  const controller = yield* ControllerTag;
  yield* controller.kill(run.id);
  const entry: AuditEntry = { runId: run.id, ts: yield* nowIso, step: "kill", outcome: `requested by ${user.id}` };
  yield* store((s) => s.appendAudit(entry));
  return { ok: true };
});

// ---- Jobs: runs defined in git, started by a human or by a schedule ----

const ownJob = (user: User, id: string) => Effect.gen(function* () {
  const jobs = yield* JobsTag;
  const job = jobs.find((j) => j.id === id && j.tenant === user.tenant); // a job of another tenant looks like a job that does not exist
  return job ?? (yield* Effect.fail(new NotFound()));
});

export const listJobs = (user: User) => Effect.gen(function* () {
  const mine = (yield* JobsTag).filter((j) => j.tenant === user.tenant);
  const visible = yield* filterAllowed(mine, (j) => allowed(user, "jobs/read", jobRef(j)));
  const controller = yield* ControllerTag;
  const states = yield* controller.scheduleStates(visible.filter((j) => j.schedule).map((j) => j.id));
  return visible.map((j): JobView => ({
    id: j.id, name: j.name, description: j.description, agentId: j.agentId, manual: j.manual,
    schedule: j.schedule && { cron: j.schedule.cron, every: j.schedule.every, timezone: j.schedule.timezone, overlap: j.schedule.overlap, ...states[j.id] },
  }));
});

/** Manual trigger: the human becomes the requester, so separation of duties keeps them from approving their own run. */
export const runJob = Effect.fn("api.runJob")(function* (user: User, id: string) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id });
  const job = yield* ownJob(user, id);
  yield* require_(user, "jobs/run", jobRef(job));
  if (!job.manual) return yield* Effect.fail(new Conflict({ reason: "this job is not started by hand" }));
  const agents = yield* store((s) => s.listAgents(user.tenant));
  if (!agents.some((a) => a.id === job.agentId)) return yield* Effect.fail(new Conflict({ reason: "agent is not registered" }));
  const runId = `run-${job.id}-${yield* Effect.sync(() => randomUUID())}`;
  const controller = yield* ControllerTag;
  yield* controller.start(runId, { agentId: job.agentId, tenant: job.tenant, requester: user.id, input: job.input });
  const startedAt = yield* nowIso;
  yield* store((s) => s.appendAudit({ runId, ts: startedAt, step: "job.started", outcome: `${job.id} by ${user.id}` }));
  return { runId };
});

const PauseBody = Schema.Struct({ paused: Schema.Boolean });
export const setJobPaused = Effect.fn("api.setJobPaused")(function* (user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id });
  const job = yield* ownJob(user, id);
  yield* require_(user, "jobs/pause", jobRef(job));
  if (!job.schedule) return yield* Effect.fail(new Conflict({ reason: "this job has no schedule" }));
  const { paused } = yield* parse(PauseBody, body);
  const controller = yield* ControllerTag;
  yield* controller.setSchedulePaused(job.id, paused, `${paused ? "paused" : "resumed"} by ${user.id}`);
  const at = yield* nowIso;
  yield* store((s) => s.appendAudit({ runId: "-", ts: at, step: "job.schedule", outcome: `${job.id} ${paused ? "paused" : "resumed"} by ${user.id}` }));
  return { ok: true, paused };
});

export const listApprovals = (user: User, status?: Approval["status"]) =>
  Effect.flatMap(store((s) => s.listApprovals(user.tenant, status)), (list) =>
    filterAllowed(list, (a) => allowed(user, "approvals/read", approvalRef(a))));

const DecisionBody = Schema.Struct({ approved: Schema.Boolean, reason: Schema.optional(Schema.String) });
const SettingsBody = Schema.Struct({ separationOfDuties: Schema.Boolean });
const parse = <S extends Schema.Decoder<unknown>>(schema: S, body: unknown): Effect.Effect<S["Type"], BadRequest, S["DecodingServices"]> =>
  Schema.decodeUnknownEffect(schema)(body).pipe(Effect.mapError(() => new BadRequest({ reason: "invalid body" })));

export const decideApproval = Effect.fn("api.decideApproval")(function* (user: User, id: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id });
  const approval = yield* store((s) => s.getApproval(id));
  if (!approval || approval.tenant !== user.tenant) return yield* Effect.fail(new NotFound());
  if (approval.status !== "pending") return yield* Effect.fail(new Conflict({ reason: "already decided" }));
  const settings = yield* store((s) => s.getSettings(user.tenant));
  yield* require_(user, "approvals/decide", approvalRef(approval), { separation_of_duties: settings.separationOfDuties });
  const { approved, reason } = yield* parse(DecisionBody, body);
  const decided: Approval = {
    ...approval, status: approved ? "approved" : "rejected", decidedBy: user.id, decidedAt: yield* nowIso, reason,
  };
  // Two approvers racing: only the first compare-and-set wins; the other gets a conflict.
  const won = yield* store((s) => s.decideApproval(decided));
  if (!won) return yield* Effect.fail(new Conflict({ reason: "already decided" }));
  yield* store((s) => s.appendAudit({ runId: approval.runId, ts: decided.decidedAt!, step: "approval.decided", outcome: `${decided.status} by ${user.id}` }));
  const controller = yield* ControllerTag;
  // The decision is recorded; delivery to the run is retried so a brief outage does not strand it.
  // A signal is idempotent for the workflow (first decision wins), so a repeat is safe.
  yield* controller.deliverApproval(approval.runId, { approvalId: approval.id, approved, approver: user.id }).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("100 millis") }),
  );
  return decided;
});

export const listAgents = (user: User) => Effect.gen(function* () {
  yield* require_(user, "agents/read", settingsRef(user));
  return yield* store((s) => s.listAgents(user.tenant));
});

export const getSettings = (user: User) => Effect.gen(function* () {
  yield* require_(user, "settings/read", settingsRef(user));
  return yield* store((s) => s.getSettings(user.tenant));
});

export const putSettings = (user: User, body: unknown) => Effect.gen(function* () {
  yield* require_(user, "settings/write", settingsRef(user));
  const { separationOfDuties } = yield* parse(SettingsBody, body);
  const next: TenantSettings = { tenant: user.tenant, separationOfDuties };
  yield* store((s) => s.putSettings(next));
  const ts = yield* nowIso;
  yield* store((s) => s.appendAudit({ runId: "-", ts, step: "settings.updated", outcome: `separationOfDuties=${separationOfDuties} by ${user.id}` }));
  return next;
});

// Internal ingest (platform services reporting in). Bodies are decoded with the shared contracts, not cast.
export const ingestRun = (body: unknown) => Effect.flatMap(parse(RunSchema, body), (run) => store((s) => s.upsertRun(run)));
export const ingestAudit = (body: unknown) => Effect.flatMap(parse(AuditEntrySchema, body), (e) => store((s) => s.appendAudit(e)));
export const ingestApproval = (body: unknown) => Effect.flatMap(parse(ApprovalSchema, body), (a) =>
  Effect.asVoid(store((s) => s.insertApprovalIfAbsent(a)))); // retries must not reopen a decided approval
