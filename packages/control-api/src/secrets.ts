import { Effect, Redacted } from "effect"
import { Unavailable } from "./errors"

/**
 * Secret store port. Names come from config in git; values never do. A name can have two active values (current and next)
 * so a secret can be rotated without a moment where callers fail. Adapters: environment (local, Compose) here;
 * AWS Secrets Manager, Azure Key Vault and GCP Secret Manager are adapters to add per cloud.
 */
export interface SecretStore {
  /** Current values, newest first. Empty when the secret is not configured. */
  get(name: string): Effect.Effect<readonly Redacted.Redacted<string>[], Unavailable>
}

const envKey = (name: string) => `SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`

/** `tickets-hook` is read from `SECRET_TICKETS_HOOK`, and `SECRET_TICKETS_HOOK_NEXT` while rotating. */
export const envSecrets = (env: Record<string, string | undefined> = process.env): SecretStore => ({
  get: (name) =>
    Effect.sync(() =>
      [env[envKey(name)], env[`${envKey(name)}_NEXT`]].filter((v): v is string => !!v).map((v) => Redacted.make(v))
    )
})

export const staticSecrets = (values: Record<string, string[]>): SecretStore => ({
  get: (name) => Effect.succeed((values[name] ?? []).map((v) => Redacted.make(v)))
})
