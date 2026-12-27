import type { TenantId } from "@agent-platform/contracts"
import { Clock, Data, Effect } from "effect"
import { tenantId } from "../domain/ids"
import { noticeOf } from "../domain/notices"
import type { ApprovalStore } from "../store/store"
import { ScopesTag, store } from "./core"

// A tenant's chat channel is told when an approval waits (`approvalsChannel` in scopes.json), as one that nobody answers
// in time ends its run. Not a handler of the domain events: those go one after another, so that a channel that hangs
// would hold up what tells a run of its turn. What is to be told is read from the approvals themselves, which also
// leaves out one that was answered meanwhile, or whose time is up.

/** The message did not arrive. The reason never holds the channel's address: whoever has that can write there. */
export class NotTold extends Data.TaggedError("NotTold")<{ readonly reason: string }> {}

/** Chat channels, each by the name of the secret that is its address. */
export interface Channels {
  say(secret: string, text: string): Effect.Effect<void, NotTold>
}

/** After its n-th failure in a row a channel is left alone n times this, and never longer than the most. */
const RETRY_STEP_MS = 10_000
const RETRY_MOST_MS = 10 * 60_000

/**
 * One round: each tenant that has a channel is told of its approvals that wait and that it was not told of, in one
 * message. A channel that takes none is tried again later, a little less often each time; the others do not wait for it.
 * An approval is told at least once: again, if the API stopped between the message and writing down that it was sent.
 */
export const approvalNotices = (channels: Channels, consoleUrl?: string) => {
  const failing = new Map<TenantId, { readonly times: number; readonly until: number }>()
  const tell = Effect.fn("api.tellOfApprovals")(function*(tenant: TenantId, secret: string) {
    const now = yield* Clock.currentTimeMillis
    const failed = failing.get(tenant)
    if (failed !== undefined && failed.until > now) return
    const waiting = yield* store((s: ApprovalStore) => s.listUntoldApprovals(tenant))
    if (waiting.length === 0) return
    yield* channels.say(secret, noticeOf(waiting, now, consoleUrl)).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          const times = (failed?.times ?? 0) + 1
          failing.set(tenant, { times, until: now + Math.min(times * RETRY_STEP_MS, RETRY_MOST_MS) })
        })
      )
    )
    failing.delete(tenant)
    yield* store((s: ApprovalStore) => s.approvalsTold(waiting.map((a) => a.id)))
  })
  return Effect.gen(function*() {
    const { tenants } = yield* ScopesTag
    yield* Effect.forEach(
      Object.entries(tenants).flatMap(([tenant, { approvalsChannel }]) =>
        approvalsChannel === undefined ? [] : [{ tenant: tenantId(tenant), secret: approvalsChannel }]
      ),
      ({ secret, tenant }) =>
        tell(tenant, secret).pipe(
          Effect.catch((e) =>
            Effect.logWarning(
              `the channel of ${tenant} was not told that approvals wait`,
              e._tag === "NotTold" ? `${secret}: ${e.reason}` : e
            )
          )
        ),
      { concurrency: 4, discard: true }
    )
  })
}
