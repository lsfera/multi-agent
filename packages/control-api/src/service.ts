import { Clock, Context, Effect, Layer, Schedule, Schema } from "effect";
import type { Authenticator } from "./auth.ts";
import { Cedar } from "@agent-platform/cedar";
import { isAllowed, type ConsoleAction, type ResourceRef } from "./authz.ts";
import type { RunController } from "./controller.ts";
import { BadRequest, Conflict, Forbidden, NotFound, Unauthenticated, Unavailable } from "./errors.ts";
import type { Store } from "./store.ts";
import type { Approval, AuditEntry, Run, TenantSettings, User } from "./types.ts";

/** ISO timestamp from the Effect Clock, so programs stay deterministic under TestClock. */
const nowIso = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

// Services are tags; programs below are pure descriptions. The HTTP edge (app.ts) runs them.
export class StoreTag extends Context.Service<StoreTag, Store>()("api/Store") {}
export class AuthTag extends Context.Service<AuthTag, Authenticator>()("api/Auth") {}
export class ControllerTag extends Context.Service<ControllerTag, RunController>()("api/Controller") {}
export type ApiServices = StoreTag | AuthTag | ControllerTag | Cedar;

export const apiLayer = <E>(d: { store: Store; auth: Authenticator; controller: RunController; cedar: Layer.Layer<Cedar, E> }) =>
  Layer.mergeAll(Layer.succeed(StoreTag, d.store), Layer.succeed(AuthTag, d.auth), Layer.succeed(ControllerTag, d.controller), d.cedar);

/** Runs a store call; the port is Effect-native, so failures are already typed as Unavailable. */
const store = <A>(f: (s: Store) => Effect.Effect<A, Unavailable>) => Effect.flatMap(StoreTag, f);

export const authenticate = (header: string | undefined) =>
  Effect.flatMap(AuthTag, (a) => {
    const user = a.authenticate(header);
    return user ? Effect.succeed(user) : Effect.fail(new Unauthenticated());
  });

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
  yield* controller.deliverApproval(approval.runId, { approved, approver: user.id }).pipe(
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

// Internal ingest (platform services reporting in). Bodies are decoded, not cast.
const Summary = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]));
const RunBody = Schema.Struct({
  id: Schema.NonEmptyString, tenant: Schema.NonEmptyString, agentId: Schema.String,
  status: Schema.Literals(["running", "waiting_approval", "succeeded", "failed", "cancelled"]),
  outcome: Schema.optional(Schema.String), startedAt: Schema.String, requester: Schema.String, summary: Summary,
});
const AuditBody = Schema.Struct({ runId: Schema.String, ts: Schema.String, step: Schema.String, outcome: Schema.String });
const ApprovalBody = Schema.Struct({
  id: Schema.NonEmptyString, runId: Schema.String, tenant: Schema.NonEmptyString, requester: Schema.String, amount: Schema.Number,
  tool: Schema.optional(Schema.String), toolDescription: Schema.optional(Schema.String), summary: Schema.optional(Summary),
  status: Schema.Literals(["pending", "approved", "rejected"]),
  decidedBy: Schema.optional(Schema.String), decidedAt: Schema.optional(Schema.String), reason: Schema.optional(Schema.String),
});
export const ingestRun = (body: unknown) => Effect.flatMap(parse(RunBody, body), (run) => store((s) => s.upsertRun(run as Run)));
export const ingestAudit = (body: unknown) => Effect.flatMap(parse(AuditBody, body), (e) => store((s) => s.appendAudit(e as AuditEntry)));
export const ingestApproval = (body: unknown) => Effect.flatMap(parse(ApprovalBody, body), (a) =>
  Effect.asVoid(store((s) => s.insertApprovalIfAbsent(a as Approval)))); // retries must not reopen a decided approval
