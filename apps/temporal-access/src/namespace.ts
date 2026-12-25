import { connectionTo, temporalAccess } from "@agent-platform/arc-runtime/temporal-access"
import { Connection } from "@temporalio/client"
import { Effect, Option, Redacted } from "effect"
import { AccessError, signCredential } from "./keys"

/** gRPC's codes. */
const NOT_FOUND = 5
const ALREADY_EXISTS = 6
const REFUSED: readonly unknown[] = [7, 16] // PERMISSION_DENIED, UNAUTHENTICATED

/** Asks the server TEMPORAL_ADDRESS names something as its administrator, for the few seconds it takes. */
const asAdministrator = <A>(keys: string, failed: string, ask: (connection: Connection) => Promise<A>) =>
  Effect.scoped(Effect.gen(function*() {
    const admin = signCredential(keys, {
      subject: "temporal-access",
      permissions: ["temporal-system:admin"],
      seconds: 300
    })
    const access = yield* temporalAccess(Effect.map(admin, ({ token }) => Option.some(Redacted.make(token))))
    const made = yield* connectionTo(access)
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Connection.connect(made),
        catch: (cause) => new AccessError({ reason: whyNot(made.address, cause) })
      }),
      (c) => Effect.promise(() => c.close().catch(() => {}))
    )
    return yield* Effect.tryPromise({
      try: () => ask(connection),
      catch: (cause) => new AccessError({ reason: `${failed}: ${whyNot(made.address, cause)}` })
    })
  }))
/** True, or false when the server answers with this code: there is nothing to do. */
const unless = (code: number, asked: Promise<unknown>) =>
  asked.then(() => true, (e: { code?: unknown }) => {
    if (e.code === code) return false
    throw e
  })

/** Makes a namespace. False when it is there already. */
export const makeNamespace = (keys: string, namespace: string, retentionDays: number) =>
  asAdministrator(keys, `${namespace} is not made`, ({ workflowService }) =>
    unless(
      ALREADY_EXISTS,
      workflowService.registerNamespace({
        namespace,
        workflowExecutionRetentionPeriod: { seconds: retentionDays * 86_400 as never }
      })
    ))

/**
 * Deletes a namespace with every run in it, what was said in them included. False when there is none. That is asked
 * by itself: what the server says of one that has just been deleted depends on how far it is with it.
 */
export const removeNamespace = (keys: string, namespace: string) =>
  asAdministrator(keys, `${namespace} is not deleted`, async ({ operatorService, workflowService }) => {
    const isThere = () => unless(NOT_FOUND, workflowService.describeNamespace({ namespace }))
    if (!(await isThere())) return false
    try {
      await operatorService.deleteNamespace({ namespace })
      return true
    } catch (e) {
      if (await isThere()) throw e
      return false
    }
  })

/** The innermost error: the client wraps the server's in words of its own. */
const innermost = (cause: unknown): unknown =>
  cause instanceof Error && cause.cause !== undefined ? innermost(cause.cause) : cause
const whyNot = (address: string, cause: unknown) => {
  const e = innermost(cause) as { code?: unknown; details?: unknown; message?: unknown }
  return REFUSED.includes(e?.code)
    ? `Temporal at ${address} refuses the signing key: give it jwks.json, which it reads again every minute`
    : `Temporal at ${address} does not answer: ${e?.details || e?.message || String(cause)}`
}
