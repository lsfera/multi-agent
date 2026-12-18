import { Data } from "effect"

// Typed failures of the API programs. One function at the HTTP edge maps them to status codes.
export class Unauthenticated extends Data.TaggedError("Unauthenticated")<{}> {}
export class Forbidden extends Data.TaggedError("Forbidden")<{}> {}
export class NotFound extends Data.TaggedError("NotFound")<{}> {}
export class Conflict extends Data.TaggedError("Conflict")<{ reason: string }> {}
export class BadRequest extends Data.TaggedError("BadRequest")<{ reason: string }> {}
/** A backing system (store, run controller) failed. Reported as 500 without detail. */
export class Unavailable extends Data.TaggedError("Unavailable")<{ cause: unknown }> {}

export type ApiError = Unauthenticated | Forbidden | NotFound | Conflict | BadRequest | Unavailable

export const statusOf = (e: ApiError): { status: 400 | 401 | 403 | 404 | 409 | 500; error: string } => {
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
      return { status: 500, error: "internal error" }
  }
}
