import type { TenantId } from "@agent-platform/contracts"
import { Data } from "effect"

// Typed failures of the API programs. One function at the HTTP edge maps them to status codes.
export class Unauthenticated extends Data.TaggedError("Unauthenticated")<{}> {}
export class Forbidden extends Data.TaggedError("Forbidden")<{}> {}
export class NotFound extends Data.TaggedError("NotFound")<{}> {}
export class Conflict extends Data.TaggedError("Conflict")<{ reason: string }> {}
export class BadRequest extends Data.TaggedError("BadRequest")<{ reason: string }> {}
/**
 * A backing system (store, run controller) failed. Said without detail: as 503, since the same may well work a moment
 * later, as when another copy of the database takes over. `lasting`: no waiting mends it, as something stored that no
 * longer holds, so 500.
 */
export class Unavailable extends Data.TaggedError("Unavailable")<{ cause: unknown; lasting?: boolean }> {}

/** Some tenants' schedules may not match their jobs; every other tenant's do. For the code that asked, never an answer. */
export class SchedulesNotSet extends Data.TaggedError("SchedulesNotSet")<{
  tenants: ReadonlySet<TenantId>
  /** What was not set, for the log. */
  what: string
}> {
  override get message() {
    return `schedules not set for ${this.what}`
  }
}

export type ApiError = Unauthenticated | Forbidden | NotFound | Conflict | BadRequest | Unavailable

export const statusOf = (e: ApiError): { status: 400 | 401 | 403 | 404 | 409 | 500 | 503; error: string } => {
  switch (e._tag) {
    case "Unauthenticated":
      return { status: 401, error: "unauthenticated" }
    case "Forbidden":
      return { status: 403, error: "forbidden" }
    case "NotFound":
      return { status: 404, error: "not found" }
    case "Conflict":
      return { status: 409, error: e.reason }
    case "BadRequest":
      return { status: 400, error: e.reason }
    case "Unavailable":
      return e.lasting ? { status: 500, error: "internal error" } : { status: 503, error: "temporarily unavailable" }
  }
}
