import { Data } from "effect"

// Typed errors: every failure the runtime can produce is named, so callers handle them explicitly.
export class PolicyUnavailable extends Data.TaggedError("PolicyUnavailable")<{ readonly cause: unknown }> {}
export class PolicyViolation extends Data.TaggedError("PolicyViolation")<{ readonly tool: string }> {}
/** `retryable: false` means trying again cannot help (a refusal, an invalid output): the activity fails without retries. */
export class BrainFailed
  extends Data.TaggedError("BrainFailed")<{ readonly cause: unknown; readonly retryable?: boolean }>
{}
export class ToolFailed extends Data.TaggedError("ToolFailed")<{ readonly tool: string; readonly cause: unknown }> {}
export class ReportFailed extends Data.TaggedError("ReportFailed")<{ readonly cause: unknown }> {}
/** A call to a peer failed. `refused`: it said no before starting anything; otherwise it may have. */
export class PeerFailed extends Data.TaggedError("PeerFailed")<{
  readonly peer: string
  readonly refused: boolean
  /** It takes no more calls just now: nothing was started, and the same call may be sent again later. */
  readonly busy?: boolean
}> {
  override get message() {
    return `the peer ${this.peer} ${this.refused ? "refused the call" : "could not be reached"}`
  }
}
/** An entry of the run record could not be written: what it describes is not carried out. */
export class RecordFailed extends Data.TaggedError("RecordFailed")<{ readonly cause: unknown }> {}
export class InvalidRun extends Data.TaggedError("InvalidRun")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}
/**
 * Why a tool failed, when the control API could not be asked what the call needs first: whether it may be made, with
 * which key, whether it was made before. Nothing was sent.
 */
const NOT_ASKED = new Set<unknown>(["control_api_unavailable", "login_unavailable", "no_ledger"])
/**
 * What failed is not the model or the tool: the control API could not be asked, or told. The same step is worth making
 * again for as long as that API may take to come back.
 */
export const apiAway = (e: RuntimeError) =>
  e._tag === "RecordFailed" || e._tag === "PolicyUnavailable" || (e._tag === "ToolFailed" && NOT_ASKED.has(e.cause))

/** The worker no longer has the agent, or an API it reads, in the version this run started with. */
export class DefinitionChanged extends Data.TaggedError("DefinitionChanged")<{ readonly agentId: string }> {
  override get message() {
    return `${this.agentId} is no longer what this run started with`
  }
}
/** What the call needs is not at this worker's host, and is at another's: a worker there is to make it. Nothing was done. */
export class ServedElsewhere extends Data.TaggedError("ServedElsewhere")<{ readonly tool: string }> {
  override get message() {
    return `${this.tool} cannot be called from here, and can from another worker's host`
  }
}
export class RegistryError extends Data.TaggedError("RegistryError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}
export class InvalidArgs extends Data.TaggedError("InvalidArgs")<{ readonly tool: string; readonly reason: string }> {
  override get message() {
    return `${this.tool}: ${this.reason}`
  }
}

/**
 * A run of another tenant reached this worker. The worker holds only its own tenant's keys, grants and logins, so it
 * neither reads nor calls anything for the run.
 */
export class WrongTenant extends Data.TaggedError("WrongTenant")<{ readonly run: string; readonly served: string }> {
  override get message() {
    return `a run of tenant ${this.run} reached a worker of tenant ${this.served}`
  }
}

/** Every failure a runtime program can end with. The activity edge maps each one, so a new one must be mapped there. */
export type RuntimeError =
  | PolicyUnavailable
  | PolicyViolation
  | BrainFailed
  | ToolFailed
  | PeerFailed
  | ReportFailed
  | RecordFailed
  | InvalidRun
  | DefinitionChanged
  | ServedElsewhere
  | RegistryError
  | InvalidArgs
  | WrongTenant
