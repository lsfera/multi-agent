import { Config, Data, Duration, Effect, Option, Redacted } from "effect"
import { readFile } from "node:fs/promises"
import { isIP } from "node:net"

// How the control API and the workers reach Temporal: the address, TLS and the credential, read alike by both. Nothing
// of Temporal's is imported, as each side has a client of its own (docs/temporal-access-plan.md).

/**
 * The credential as it is now, none when the deployment has none. It is read again while a connection lives, so one that
 * is replaced is taken up without a restart.
 */
export type ReadCredential = Effect.Effect<Option.Option<Redacted.Redacted<string>>, unknown>

export class BadTemporalAccess extends Data.TaggedError("BadTemporalAccess")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

export interface TemporalAccess {
  readonly address: string
  /** TEMPORAL_TLS. When it is not set, TLS goes with a credential or an authority: neither is used without it by chance. */
  readonly tls: "on" | "off" | undefined
  /** The authority (PEM) that signed the server's certificate, when it is not one this machine knows. */
  readonly authority: Uint8Array | undefined
  readonly credential: ReadCredential
  /** TEMPORAL_CHECK_SECONDS: how often the credential is read again, and a worker asks whether it is still let in. */
  readonly check: Duration.Input
}

const CHECK = "30 seconds"

/** A server that takes anyone's call, as in development: no TLS, no credential. */
export const openTemporal = (address = "localhost:7233"): TemporalAccess => ({
  address,
  tls: "off",
  authority: undefined,
  credential: Effect.succeedNone,
  check: CHECK
})

/** An empty setting is one that is not set: a templated deployment often leaves it so. */
const setting = (name: string) =>
  Effect.map(Config.option(Config.String(name)), Option.filter((value) => value.trim() !== ""))

/** TEMPORAL_ADDRESS (localhost:7233), TEMPORAL_TLS (on|off), TEMPORAL_TLS_CA (a file, PEM) and TEMPORAL_CHECK_SECONDS (30). */
export const temporalAccess = (credential: ReadCredential) =>
  Effect.gen(function*() {
    const address = Option.getOrElse(yield* setting("TEMPORAL_ADDRESS"), () => "localhost:7233")
    const tls = Option.getOrUndefined(yield* setting("TEMPORAL_TLS"))
    if (tls !== undefined && tls !== "on" && tls !== "off") {
      return yield* Effect.fail(new BadTemporalAccess({ reason: `TEMPORAL_TLS is on or off, not "${tls}"` }))
    }
    const file = Option.getOrUndefined(yield* setting("TEMPORAL_TLS_CA"))
    if (file !== undefined && tls === "off") {
      return yield* Effect.fail(
        new BadTemporalAccess({ reason: "TEMPORAL_TLS_CA is set and TEMPORAL_TLS is off: set one of them" })
      )
    }
    const authority = file === undefined ? undefined : yield* Effect.tryPromise({
      try: () => readFile(file),
      catch: () => new BadTemporalAccess({ reason: `TEMPORAL_TLS_CA cannot be read: ${file}` })
    })
    const seconds = yield* Config.option(Config.Number("TEMPORAL_CHECK_SECONDS"))
    if (Option.isSome(seconds) && !(seconds.value >= 1)) {
      return yield* Effect.fail(new BadTemporalAccess({ reason: "TEMPORAL_CHECK_SECONDS is a number, at least 1" }))
    }
    const check = Option.match(seconds, { onNone: (): Duration.Input => CHECK, onSome: (s) => Duration.seconds(s) })
    return { address, tls, authority, credential, check } satisfies TemporalAccess
  })

/** What both of Temporal's connections are made with. `tls` is always said: left out, the clients decide it themselves. */
export interface TemporalConnection {
  readonly address: string
  readonly tls: boolean | { serverRootCACertificate: Uint8Array }
  readonly apiKey?: string
}

/** The settings of a new connection, with the credential as it is now. */
export const connectionTo = (access: TemporalAccess): Effect.Effect<TemporalConnection, BadTemporalAccess> =>
  Effect.gen(function*() {
    const credential = yield* access.credential.pipe(
      Effect.mapError((cause) => new BadTemporalAccess({ reason: `the Temporal credential cannot be read: ${cause}` }))
    )
    const encrypted = access.tls === undefined
      ? Option.isSome(credential) || access.authority !== undefined
      : access.tls === "on"
    // The client library refuses an IP address as the name to check the certificate for, and only says it cannot connect.
    if (encrypted && isIP(access.address.replace(/:\d+$/, "").replace(/^\[|\]$/g, "")) !== 0) {
      return yield* Effect.fail(
        new BadTemporalAccess({
          reason: `over TLS, TEMPORAL_ADDRESS must be a name, not an IP address: ${access.address}`
        })
      )
    }
    return {
      address: access.address,
      tls: encrypted && access.authority ? { serverRootCACertificate: access.authority } : encrypted,
      ...(Option.isSome(credential) ? { apiKey: Redacted.value(credential.value) } : {})
    }
  })

const READ_TIMEOUT = "10 seconds"

/**
 * One look at whether the credential was replaced, to be repeated while the connection made with `made` lives: a changed
 * one is given to it (`give`). It never fails: whatever is wrong with the store, the last credential is still the best
 * there is. Only a connection made with a credential is given another, as that decided whether it has TLS.
 */
export const renewal = (
  access: TemporalAccess,
  made: TemporalConnection,
  give: (credential: string) => void | Promise<void>
): Effect.Effect<void> => {
  let current = made.apiKey
  let said = ""
  /** Once for each thing that is wrong, not at every look. */
  const say = (problem: string) =>
    Effect.suspend(() => {
      if (problem === said) return Effect.void
      said = problem
      return problem === "" ? Effect.void : Effect.logWarning(problem)
    })
  return access.credential.pipe(
    Effect.timeout(READ_TIMEOUT),
    Effect.flatMap((read) =>
      Effect.gen(function*() {
        const now = Option.getOrUndefined(Option.map(read, Redacted.value))
        if (now === current) return yield* say("")
        if (now === undefined) return yield* say("the Temporal credential is gone; the last one is still used")
        if (current === undefined) return yield* say("there is a Temporal credential now: start again to use it")
        yield* Effect.tryPromise(async () => give(now))
        current = now
        yield* say("")
        yield* Effect.logInfo("the Temporal credential was replaced")
      })
    ),
    Effect.catch((e) => say(`the Temporal credential cannot be renewed, the last one is still used: ${e}`))
  )
}
