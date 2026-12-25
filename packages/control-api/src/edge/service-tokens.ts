import { Data, Option } from "effect"

// The internal ingest endpoints and the installer endpoints are guarded by shared secrets. The repo ships well-known
// development values so dev login works with no setup; they must never guard a deployment that uses OIDC.
//
// Workers use one ingest credential per tenant (`INGEST_TOKENS=acme=<token>,globex=<token>`): what a credential reports
// or reads is its tenant's, so one tenant's worker cannot write into another's runs. `INGEST_TOKEN` is the single
// development credential that is tied to no tenant, and exists only with dev login.
//
// Installers the same (`INSTALLER_TOKENS`): each worker machine has one, which holds the credentials of its tenants.
// `INSTALLER_TOKEN` is one for every tenant, for an installer that serves them all.

export const DEV_INGEST_TOKEN = "dev-ingest"
export const DEV_INSTALLER_TOKEN = "dev-installer"

/** OIDC is configured but a service token is unset, empty or a public development value: /internal or /installer would be guarded by a guessable secret. */
export class MissingServiceTokens extends Data.TaggedError("MissingServiceTokens")<{ missing: readonly string[] }> {
  override get message() {
    return `OIDC_ISSUER is set, so ${
      this.missing.join(" and ")
    } must be set to private values (not empty, not the development default; INGEST_TOKENS and INSTALLER_TOKENS are one \`tenant=token\` per tenant, each token its own)`
  }
}

const isPublic = (token: string) => token === DEV_INGEST_TOKEN || token === DEV_INSTALLER_TOKEN

/** `acme=a,globex=b` as tenant to token. Undefined when an entry is malformed, a token is a development value or two tenants share one. */
export const parseTenantTokens = (raw: string): Record<string, string> | undefined => {
  const out: Record<string, string> = {}
  for (const entry of raw.split(",").map((e) => e.trim()).filter((e) => e !== "")) {
    const at = entry.indexOf("=")
    const tenant = at > 0 ? entry.slice(0, at).trim() : ""
    const token = at > 0 ? entry.slice(at + 1).trim() : ""
    if (tenant === "" || token === "" || isPublic(token) || tenant in out) return undefined
    out[tenant] = token
  }
  const tokens = Object.values(out)
  return tokens.length > 0 && new Set(tokens).size === tokens.length ? out : undefined
}

export interface ServiceTokens {
  /** The development credential for any tenant. Never with OIDC. */
  ingest: string | undefined
  ingestTokens: Record<string, string>
  /** The credential for any tenant. With OIDC only when it was set. */
  installer: string | undefined
  installerTokens: Record<string, string>
}

/** The tokens to use: configured values, or the development defaults only when dev login is in use (no OIDC issuer). */
export const resolveServiceTokens = (
  { oidc, ingest, ingestTokens, installer, installerTokens }: {
    oidc: boolean
    ingest: Option.Option<string>
    ingestTokens: Option.Option<string>
    installer: Option.Option<string>
    installerTokens: Option.Option<string>
  }
): ServiceTokens | MissingServiceTokens => {
  const tokensOf = Option.match({ onNone: () => ({}), onSome: parseTenantTokens })
  const parsed = tokensOf(ingestTokens)
  // An installer is told more than a worker, so a worker's credential must not do for one.
  const given = tokensOf(installerTokens)
  const ofWorkers = new Set(Object.values(parsed ?? {}))
  const installers = given && Object.values(given).some((t) => ofWorkers.has(t)) ? undefined : given
  const installerUnusable = Option.isSome(installer)
    ? installer.value.trim() === "" || installer.value === DEV_INSTALLER_TOKEN
    : Object.keys(installers ?? {}).length === 0
  const missing = [
    // With OIDC only per-tenant credentials exist: the credential tied to no tenant is not mounted at all.
    ...(oidc && (parsed === undefined || Object.keys(parsed).length === 0) ? ["INGEST_TOKENS"] : []),
    ...(!oidc && parsed === undefined ? ["INGEST_TOKENS"] : []),
    ...(installers === undefined || (oidc && installerUnusable)
      ? [Option.isSome(installer) && installers !== undefined ? "INSTALLER_TOKEN" : "INSTALLER_TOKENS"]
      : [])
  ]
  if (missing.length > 0 || parsed === undefined || installers === undefined) {
    return new MissingServiceTokens({ missing })
  }
  return {
    ingest: oidc ? undefined : Option.getOrElse(ingest, () => DEV_INGEST_TOKEN),
    ingestTokens: parsed,
    installer: Option.getOrElse(installer, () => oidc ? undefined : DEV_INSTALLER_TOKEN),
    installerTokens: installers
  }
}
