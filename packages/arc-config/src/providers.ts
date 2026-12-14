import { Data, Effect } from "effect"
import pg from "pg"
import { postgresConfig, postgresSecrets } from "./postgres"
import { envSecrets, fileSecrets, type SecretStore } from "./secrets"
import { bundleConfig, type ConfigSource, type ConfigSourceError, fileConfig, type FileLocations } from "./source"

// Which provider a process uses is named by its environment. A cloud provider is one more entry in these tables.

export type Env = Record<string, string | undefined>

export class ProviderError extends Data.TaggedError("ProviderError")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const needs = (env: Env, variable: string, provider: string) =>
  env[variable]
    ? Effect.succeed(env[variable])
    : Effect.fail(new ProviderError({ reason: `provider ${provider} needs ${variable}` }))

/** `SECRETS_DATABASE_URL` or `CONFIG_DATABASE_URL`, else `DATABASE_URL`. */
export const databaseFor = (env: Env, variable: "SECRETS_DATABASE_URL" | "CONFIG_DATABASE_URL") => {
  const url = env[variable] || env.DATABASE_URL
  if (!url) {
    return Effect.fail(new ProviderError({ reason: `provider postgres needs ${variable} or DATABASE_URL` }))
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: 2,
    allowExitOnIdle: true,
    connectionTimeoutMillis: 5000,
    query_timeout: 5000
  })
  pool.on("error", () => {}) // a lost idle connection shows up as a failed read on the next call
  return Effect.succeed(pool)
}

/** `SECRETS_KEY`: 32 random bytes in base64 (`openssl rand -base64 32`). It must not be stored in the database. */
export const encryptionKey = (env: Env, variable: "SECRETS_KEY" | "SECRETS_KEY_PREVIOUS" = "SECRETS_KEY") => {
  const key = Buffer.from(env[variable] ?? "", "base64")
  return key.length === 32
    ? Effect.succeed(key)
    : Effect.fail(new ProviderError({ reason: `provider postgres needs ${variable}: 32 bytes in base64` }))
}

export const secretProviders: Record<string, (env: Env) => Effect.Effect<SecretStore, ProviderError>> = {
  env: (env) => Effect.succeed(envSecrets(env)),
  file: (env) => Effect.map(needs(env, "SECRETS_DIR", "file"), fileSecrets),
  postgres: (env) =>
    Effect.gen(function*() {
      const key = yield* encryptionKey(env)
      // Set only while the key is being changed.
      const previous = env.SECRETS_KEY_PREVIOUS ? [yield* encryptionKey(env, "SECRETS_KEY_PREVIOUS")] : []
      return postgresSecrets(yield* databaseFor(env, "SECRETS_DATABASE_URL"), key, ...previous)
    })
}

type ConfigProviderFactory = (
  env: Env,
  files: FileLocations
) => Effect.Effect<ConfigSource, ProviderError | ConfigSourceError>

export const configProviders: Record<string, ConfigProviderFactory> = {
  file: (_env, files) => Effect.succeed(fileConfig(files)),
  env: (env) => Effect.flatMap(needs(env, "PLATFORM_CONFIG", "env"), bundleConfig),
  postgres: (env) => Effect.map(databaseFor(env, "CONFIG_DATABASE_URL"), postgresConfig)
}

/** An unknown name fails: falling back to another provider would read other values than the ones meant. */
const pick = <A>(table: Record<string, A>, variable: string, name: string) => {
  const found = Object.hasOwn(table, name) ? table[name] : undefined
  return found !== undefined
    ? Effect.succeed(found)
    : Effect.fail(
      new ProviderError({ reason: `${variable}=${name}: unknown, use one of ${Object.keys(table).join(", ")}` })
    )
}

/** `SECRETS_PROVIDER`, default `env`. */
export const secretsProvider = (env: Env = process.env, providers = secretProviders) =>
  Effect.flatMap(pick(providers, "SECRETS_PROVIDER", env.SECRETS_PROVIDER || "env"), (make) => make(env))

/** `CONFIG_PROVIDER`, default `file`. `files` is where this process keeps the documents when the provider is `file`. */
export const configProvider = (files: FileLocations, env: Env = process.env, providers = configProviders) =>
  Effect.flatMap(pick(providers, "CONFIG_PROVIDER", env.CONFIG_PROVIDER || "file"), (make) => make(env, files))
