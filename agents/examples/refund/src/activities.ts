import type { Ports, AuditEntry } from "./types";

// Activities are thin wrappers over the ports, so the workflow never touches I/O directly.
export function createActivities(p: Ports) {
  return {
    getOrder: (orderId: string) => p.orders.get(orderId),
    proposeStep: (ctx: { orderId: string; amount: number; step: number }) => p.model.propose(ctx),
    decidePolicy: (req: Parameters<Ports["policy"]["decide"]>[0]) => p.policy.decide(req),
    refund: (req: Parameters<Ports["payments"]["refund"]>[0]) => p.payments.refund(req),
    requestApproval: (req: Parameters<Ports["approvals"]["request"]>[0]) => p.approvals.request(req),
    audit: (entry: AuditEntry) => p.audit.record(entry),
  };
}
export type Activities = ReturnType<typeof createActivities>;
