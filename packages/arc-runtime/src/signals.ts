// Effect-free: the workflow imports this file, so it must stay plain TypeScript.

/** A human decision for one specific approval request. The id ties it to the request it answers. */
export interface ApprovalDecisionSignal {
  approvalId: string
  approved: boolean
  approver: string
}

/**
 * Accepts a decision only while its approval is the one being waited on, and only the first one.
 * A late or duplicate signal for an earlier request (delivery is retried) must never answer a later request.
 */
export const acceptDecision = (
  pendingApprovalId: string | undefined,
  current: ApprovalDecisionSignal | undefined,
  incoming: ApprovalDecisionSignal
): ApprovalDecisionSignal | undefined =>
  current ?? (pendingApprovalId !== undefined && incoming.approvalId === pendingApprovalId ? incoming : undefined)
