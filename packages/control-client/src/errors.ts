import { Data } from "effect"

/** The control API could not be reached, or its answer was not what it should be. */
export class ControlApiUnavailable extends Data.TaggedError("ControlApiUnavailable")<{ cause: unknown }> {}
