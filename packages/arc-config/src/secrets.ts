import { Data, Effect, Option, Redacted, Schema } from "effect"
import { readFile } from "node:fs/promises"
import { join } from "node:path"

// Secret store port. Names come from config in git; values never do. A name can have two active values (current and next)
// so a secret can be rotated without a moment where callers fail.

/** No path separators and no leading dot, so a name is safe as a file name. */
export const SecretName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/u))
export const isSecretName = Schema.is(SecretName)

/** The store could not answer. Not the same as "not configured": callers must not treat it as absent. */
export class SecretsError extends Data.TaggedError("SecretsError")<{
  readonly name_: string
  readonly reason: "invalid_name" | "unreadable"
}> {
  override get message() {
    return `secret ${this.name_}: ${this.reason}`
  }
}

export class SecretMissing extends Data.TaggedError("SecretMissing")<{ readonly name_: string }> {
  override get message() {
    return `secret ${this.name_} is not configured`
  }
}

export interface SecretStore {
  /** Current values, newest first. Empty when the secret is not configured. */
  get(name: string): Effect.Effect<readonly Redacted.Redacted<string>[], SecretsError>
}

/** The current value, for callers that cannot go on without one. */
export const requireSecret = (store: SecretStore, name: string) =>
  Effect.flatMap(
    store.get(name),
    ([value]) => value ? Effect.succeed(value) : Effect.fail(new SecretMissing({ name_: name }))
  )

const redacted = (values: readonly (string | undefined)[]) =>
  values.filter((v): v is string => !!v).map((v) => Redacted.make(v))

/** Every adapter refuses the same names, so a name that works locally works everywhere. */
const store = (
  read: (name: string) => Effect.Effect<readonly (string | undefined)[], SecretsError>
): SecretStore => ({
  get: (name) =>
    isSecretName(name)
      ? Effect.map(read(name), redacted)
      : Effect.fail(new SecretsError({ name_: name, reason: "invalid_name" }))
})

const envKey = (name: string) => `SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`

/** `tickets-hook` is read from `SECRET_TICKETS_HOOK`, and `SECRET_TICKETS_HOOK_NEXT` while rotating. */
export const envSecrets = (env: Record<string, string | undefined> = process.env): SecretStore =>
  store((name) => Effect.sync(() => [env[envKey(name)], env[`${envKey(name)}_NEXT`]]))

/**
 * The platform's own credential for Temporal: a worker's opens its tenant's namespace, the control API's every tenant's.
 * No tenant may use the secret for anything else (`isPlatformSecret`).
 */
const TEMPORAL = "temporal"
export const temporalCredential = (secrets: SecretStore) =>
  Effect.map(secrets.get(TEMPORAL), ([value]) => Option.fromUndefinedOr(value))

/**
 * A tenant's credential at the control API for the installers of its worker machines. Its clients at the token issuer of
 * such a machine have secrets made from it too (arc-mcp, `clientSecretFrom`). No tenant's to use, as the one above.
 */
const INSTALLER = "installer"
export const installerCredential = (secrets: SecretStore) =>
  Effect.map(secrets.get(INSTALLER), ([value]) => Option.fromUndefinedOr(value))

const PLATFORM = [TEMPORAL, INSTALLER].map(envKey)
/**
 * Whether a name reads one of the platform's own secrets, under any adapter: `Temporal` is the same variable, and
 * `temporal.next` is its next value.
 */
export const isPlatformSecret = (name: string) => PLATFORM.some((p) => [p, `${p}_NEXT`].includes(envKey(name)))

/**
 * One file per secret: `<dir>/tickets-hook`, and `<dir>/tickets-hook.next` while rotating. Read on every call, so a
 * rotated mount is picked up without a restart. One trailing newline is dropped.
 */
export const fileSecrets = (dir: string): SecretStore =>
  store((name) =>
    Effect.forEach([name, `${name}.next`], (file) =>
      Effect.tryPromise({
        try: () =>
          readFile(join(dir, file), "utf8").then(
            (text) => text.replace(/\r?\n$/, ""),
            (e: NodeJS.ErrnoException) => {
              if (e.code === "ENOENT") return undefined
              throw e
            }
          ),
        catch: () => new SecretsError({ name_: name, reason: "unreadable" })
      }))
  )

/** Fixed values, for tests. */
export const staticSecrets = (values: Record<string, string[]>): SecretStore =>
  store((name) => Effect.sync(() => values[name] ?? []))
