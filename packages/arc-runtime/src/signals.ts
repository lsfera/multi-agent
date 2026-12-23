// Effect-free: the workflow imports this file, so it must stay plain TypeScript.

/** The tool a conversational agent asks the person with. Asking is not an action: it needs no policy and runs nothing. */
export const ASK_TOOL = "ask_user"
/** The built-in read by which an agent loads one of its skills. */
export const READ_SKILL_TOOL = "read_skill"

/** The tool a lead agent hands work to its team with. What it may do is checked by policy, as a read is. */
export const DELEGATE_TOOL = "delegate"
/** Tasks in one call, and member runs in one run of a lead. */
export const MAX_TASKS = 5
export const MAX_MEMBER_RUNS = 20

/** What a person answered. The step names the question it answers, so a late or repeated send answers no other. */
export interface MessageSignal {
  step: number
  text: string
  by: string
}

/** A human decision for one specific approval request. The id ties it to the request it answers. */
export interface ApprovalDecisionSignal {
  approvalId: string
  approved: boolean
  approver: string
  /** The tenant the decision was made in. Absent only from a control API of before this was said. */
  tenant?: string
}

/** The id of the approval a run asks for at a step. The control API takes no other id for that run. */
export const approvalIdOf = (runId: string, step: number | string) => `appr-${runId}-${step}`

/**
 * Accepts a decision only while its approval is the one being waited on, and only the first one.
 * A late or duplicate signal for an earlier request (delivery is retried) must never answer a later request, and a
 * decision made in another tenant answers none.
 */
export const acceptDecision = (
  pendingApprovalId: string | undefined,
  current: ApprovalDecisionSignal | undefined,
  incoming: ApprovalDecisionSignal,
  tenant: string
): ApprovalDecisionSignal | undefined =>
  current ?? (pendingApprovalId !== undefined && incoming.approvalId === pendingApprovalId &&
      (incoming.tenant === undefined || incoming.tenant === tenant)
    ? incoming
    : undefined)
