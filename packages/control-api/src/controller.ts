import { Client, Connection } from "@temporalio/client";
import { Effect, type Scope } from "effect";
import { Unavailable } from "./errors";

// Port to the durable-step engine, so the API does not depend on Temporal directly.
export interface RunController {
  deliverApproval(runId: string, decision: { approvalId: string; approved: boolean; approver: string }): Effect.Effect<void, Unavailable>;
  kill(runId: string): Effect.Effect<void, Unavailable>;
}

const attempt = (f: () => Promise<unknown>) => Effect.tryPromise({ try: f, catch: (cause) => new Unavailable({ cause }) }).pipe(Effect.asVoid);

/** Scoped Temporal adapter: the connection is closed when the scope ends (graceful shutdown). */
export const temporalControllerScoped = (address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233"): Effect.Effect<RunController, Unavailable, Scope.Scope> =>
  Effect.gen(function* () {
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({ try: () => Connection.connect({ address }), catch: (cause) => new Unavailable({ cause }) }),
      (c) => Effect.promise(() => c.close()),
    );
    const client = new Client({ connection });
    return {
      deliverApproval: (runId, d) => attempt(() => client.workflow.getHandle(runId).signal("approval", d)),
      kill: (runId) => attempt(() => client.workflow.getHandle(runId).signal("kill")),
    } satisfies RunController;
  });

/** Temporal adapter, unscoped (tests): run id == workflow id; signals match the refund workflow ("approval", "kill"). */
export async function createTemporalController(address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233"): Promise<RunController> {
  const client = new Client({ connection: await Connection.connect({ address }) });
  return {
    deliverApproval: (runId, d) => attempt(() => client.workflow.getHandle(runId).signal("approval", d)),
    kill: (runId) => attempt(() => client.workflow.getHandle(runId).signal("kill")),
  };
}

export class RecordingController implements RunController {
  approvals: Array<{ runId: string; approvalId: string; approved: boolean; approver: string }> = [];
  kills: string[] = [];
  deliverApproval = (runId: string, d: { approvalId: string; approved: boolean; approver: string }) => Effect.sync(() => { this.approvals.push({ runId, ...d }); });
  kill = (runId: string) => Effect.sync(() => { this.kills.push(runId); });
}
