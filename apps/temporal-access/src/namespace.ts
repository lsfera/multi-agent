import { connectionTo, temporalAccess } from "@agent-platform/arc-runtime/temporal-access"
import { Connection } from "@temporalio/client"
import { Effect, Option, Redacted } from "effect"
import { AccessError, signCredential } from "./keys"

/** gRPC's codes. */
const ALREADY_EXISTS = 6
const REFUSED: readonly unknown[] = [7, 16] // PERMISSION_DENIED, UNAUTHENTICATED

/** Makes a namespace on the server TEMPORAL_ADDRESS names, as the server's administrator for the few seconds it takes. False when it is there already. */
export const makeNamespace = (keys: string, namespace: string, retentionDays: number) =>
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
      try: () =>
        connection.workflowService.registerNamespace({
          namespace,
          workflowExecutionRetentionPeriod: { seconds: retentionDays * 86_400 as never }
        }).then(() => true, (e: { code?: unknown }) => {
          if (e.code === ALREADY_EXISTS) return false
          throw e
        }),
      catch: (cause) => new AccessError({ reason: `${namespace} is not made: ${whyNot(made.address, cause)}` })
    })
  }))
/** The innermost error: the client wraps the server's in words of its own. */
const innermost = (cause: unknown): unknown =>
  cause instanceof Error && cause.cause !== undefined ? innermost(cause.cause) : cause
const whyNot = (address: string, cause: unknown) => {
  const e = innermost(cause) as { code?: unknown; details?: unknown; message?: unknown }
  return REFUSED.includes(e?.code)
    ? `Temporal at ${address} refuses the signing key: give it jwks.json, which it reads again every minute`
    : `Temporal at ${address} does not answer: ${e?.details || e?.message || String(cause)}`
}
