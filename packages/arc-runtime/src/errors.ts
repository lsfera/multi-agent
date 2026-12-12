import { Data } from "effect";

// Typed errors: every failure the runtime can produce is named, so callers handle them explicitly.
export class PolicyUnavailable extends Data.TaggedError("PolicyUnavailable")<{ readonly cause: unknown }> {}
export class PolicyViolation extends Data.TaggedError("PolicyViolation")<{ readonly tool: string }> {}
export class BrainFailed extends Data.TaggedError("BrainFailed")<{ readonly cause: unknown }> {}
export class ToolFailed extends Data.TaggedError("ToolFailed")<{ readonly tool: string; readonly cause: unknown }> {}
export class ReportFailed extends Data.TaggedError("ReportFailed")<{ readonly cause: unknown }> {}
export class InvalidRun extends Data.TaggedError("InvalidRun")<{ readonly reason: string }> {
  override get message() { return this.reason; }
}
export class RegistryError extends Data.TaggedError("RegistryError")<{ readonly reason: string }> {
  override get message() { return this.reason; }
}
export class InvalidArgs extends Data.TaggedError("InvalidArgs")<{ readonly tool: string; readonly reason: string }> {
  override get message() { return `${this.tool}: ${this.reason}`; }
}
