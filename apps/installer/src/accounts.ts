import { installerCredential, secretsProvider } from "@agent-platform/arc-config"
import { Data, Effect, Option, Redacted } from "effect"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { parseEnv } from "node:util"
import type { Account } from "./daemon"

// Whom the installer of a worker machine works for: the tenants whose workers run there. Each has a folder with the very
// settings and secrets its worker is given (deploy/hosts/release.sh), and what the installer needs is among them: where the
// control API is, the tenant's own credential for it (the secret `installer`), and the secrets its servers are started with.

export class BadTenants extends Data.TaggedError("BadTenants")<{ readonly reason: string }> {
  override get message() {
    return this.reason
  }
}

const read = <A>(what: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (e) => new BadTenants({ reason: `${what}: ${(e as Error).message}` }) })

/** Every tenant of the folder, and an account for each that has a credential. */
export const accountsOf = (folder: string) =>
  Effect.gen(function*() {
    const all = yield* read(folder, () => readdir(folder, { withFileTypes: true }))
    const tenants = all.filter((e) => e.isDirectory()).map((e) => e.name).sort()
    const accounts: Account[] = []
    for (const tenant of tenants) {
      const at = join(folder, tenant)
      const env = parseEnv(yield* read(`the settings of ${tenant}`, () => readFile(join(at, "env"), "utf8")))
      const files = join(at, "secrets")
      const own = yield* Effect.promise(() => stat(files).then((s) => s.isDirectory(), () => false))
      // The settings name the folder as the worker sees it.
      const secrets = yield* secretsProvider(own ? { ...env, SECRETS_DIR: files } : env)
      const token = yield* installerCredential(secrets)
      if (Option.isNone(token)) {
        yield* Effect.logWarning(`${tenant} has no secret "installer": what it is granted is not installed here`)
        continue
      }
      if (!env.CONTROL_API_URL) return yield* new BadTenants({ reason: `${tenant} has no CONTROL_API_URL` })
      accounts.push({ tenant, apiUrl: env.CONTROL_API_URL, token: Redacted.value(token.value), secrets })
    }
    return { tenants, accounts }
  })
