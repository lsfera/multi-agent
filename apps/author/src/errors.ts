import { Data, Effect } from "effect"

/** Why the kit did not do what it was asked, said to whoever asked: a person, or their assistant. */
export class AuthorError extends Data.TaggedError("AuthorError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

export const refuse = (reason: string) => Effect.fail(new AuthorError({ reason }))

export const messageOf = (e: unknown) => e instanceof Error ? e.message : String(e)

/** File work that can fail, with what was being done. */
export const files = <A>(doing: string, work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (e) => new AuthorError({ reason: `${doing}: ${messageOf(e)}` }) })
