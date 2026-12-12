import {
  proxyActivities, defineSignal, setHandler, condition, workflowInfo, isCancellation, CancellationScope,
} from "@temporalio/workflow";
import type { Activities } from "./activities";
import type { ApprovalDecision, RefundInput, RefundResult } from "./types";

export const approvalSignal = defineSignal<[ApprovalDecision]>("approval");
export const killSignal = defineSignal("kill");

// Short bounded retries; exhausting them is handled below, never retried forever.
const act = proxyActivities<Activities>({
  startToCloseTimeout: "5 seconds",
  retry: { initialInterval: "50 milliseconds", backoffCoefficient: 1, maximumAttempts: 3 },
});

export async function refundWorkflow(input: RefundInput): Promise<RefundResult> {
  const runId = workflowInfo().workflowId;
  let decision: ApprovalDecision | undefined;
  let killed = false;
  setHandler(approvalSignal, (d) => { decision ??= d; });
  setHandler(killSignal, () => { killed = true; });

  const audit = (step: string, outcome: string) => act.audit({ runId, step, outcome });
  const finish = async (r: RefundResult, step = "finish"): Promise<RefundResult> => {
    await audit(step, r.status);
    return r;
  };

  try {
    // Read tool: policy first, fail closed if the policy engine is unreachable.
    const readPolicy = await act.decidePolicy({ tool: "orders.read", amount: 0 }).catch(() => "deny" as const);
    if (readPolicy === "deny") return await finish({ status: "denied" }, "policy.read");

    const order = await act.getOrder(input.orderId);

    for (let step = 0; step < input.maxSteps; step++) {
      if (killed) return await finish({ status: "cancelled" });

      let proposal;
      try {
        proposal = await act.proposeStep({ orderId: order.orderId, amount: order.amount, step });
      } catch {
        return await finish({ status: "parked" }, "model");
      }
      if (proposal.action === "lookup") continue; // the model asked for more context: counts as a step

      // Write tool: policy decides; the model only proposed.
      const verdict = await act
        .decidePolicy({ tool: "payments.refund", amount: proposal.amount })
        .catch(() => "deny" as const);
      if (verdict === "deny") return await finish({ status: "denied" }, "policy.write");

      if (verdict === "require_approval") {
        await act.requestApproval({ workflowId: runId, orderId: order.orderId, amount: proposal.amount });
        await audit("approval.requested", "pending");
        const got = await condition(() => decision !== undefined || killed, input.approvalTimeoutMs);
        if (killed) return await finish({ status: "cancelled" });
        if (!got) return await finish({ status: "approval_timeout" }, "approval"); // never refund on timeout
        if (!decision!.approved) return await finish({ status: "rejected" }, "approval");
        await audit("approval.granted", "approved");
      }

      try {
        // The idempotency key is stable across retries and worker crashes.
        const { refundId } = await act.refund({
          idempotencyKey: `${runId}:refund`, orderId: order.orderId, amount: proposal.amount,
        });
        return await finish({ status: "refunded", refundId }, "payment");
      } catch {
        return await finish({ status: "escalated" }, "payment"); // bounded retries exhausted: human queue
      }
    }
    return await finish({ status: "step_limit" });
  } catch (e) {
    if (isCancellation(e)) {
      await CancellationScope.nonCancellable(() => audit("finish", "cancelled"));
      return { status: "cancelled" };
    }
    throw e;
  }
}
