import { Client, Connection } from "@temporalio/client";

// Port to the durable-step engine, so the API does not depend on Temporal directly.
export interface RunController {
  deliverApproval(runId: string, decision: { approved: boolean; approver: string }): Promise<void>;
  kill(runId: string): Promise<void>;
}

/** Temporal adapter: run id == workflow id; signals match the refund workflow ("approval", "kill"). */
export async function createTemporalController(address = process.env.TEMPORAL_ADDRESS ?? "localhost:7233"): Promise<RunController> {
  const client = new Client({ connection: await Connection.connect({ address }) });
  return {
    deliverApproval: (runId, d) => client.workflow.getHandle(runId).signal("approval", d),
    kill: (runId) => client.workflow.getHandle(runId).signal("kill"),
  };
}

export class RecordingController implements RunController {
  approvals: Array<{ runId: string; approved: boolean; approver: string }> = [];
  kills: string[] = [];
  async deliverApproval(runId: string, d: { approved: boolean; approver: string }) { this.approvals.push({ runId, ...d }); }
  async kill(runId: string) { this.kills.push(runId); }
}
