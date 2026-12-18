import { Data, Option } from "effect"

// The internal ingest endpoints and the installer endpoints are guarded by shared secrets. The repo ships well-known
// development values so dev login works with no setup; they must never guard a deployment that uses OIDC.
//
// Workers use one ingest credential per tenant (`INGEST_TOKENS=acme=<token>,globex=<token>`): what a credential reports
// or reads is its tenant's, so one tenant's worker cannot write into another's runs. `INGEST_TOKEN` is the single
// development credential that is tied to no tenant, and exists only with dev login.

export const DEV_INGEST_TOKEN = "dev-ingest"
export const DEV_INSTALLER_TOKEN = "dev-installer"

/** OIDC is configured but a service token is unset, empty or a public development value: /internal or /installer would be guarded by a guessable secret. */
export class MissingServiceTokens extends Data.TaggedError("MissingServiceTokens")<{ missing: readonly string[] }> {
  override get message() {
    return `OIDC_ISSUER is set, so ${
      this.missing.join(" and ")
    } must be set to private values (not empty, not the development default; INGEST_TOKENS is one \`tenant=token\` per tenant, each token its own)`
  }
}

/** `acme=a,globex=b` as tenant to token. Undefined when an entry is malformed, a token is a development value or two tenants share one. */
export const parseIngestTokens = (raw: string): Record<string, string> | undefined => {
  const out: Record<string, string> = {}
  for (const entry of raw.split(",").map((e) => e.trim()).filter((e) => e !== "")) {
    const at = entry.indexOf("=")
    const tenant = at > 0 ? entry.slice(0, at).trim() : ""
    const token = at > 0 ? entry.slice(at + 1).trim() : ""
    if (tenant === "" || token === "" || token === DEV_INGEST_TOKEN || tenant in out) return undefined
    out[tenant] = token
  }
  const tokens = Object.values(out)
  return tokens.length > 0 && new Set(tokens).size === tokens.length ? out : undefined
}

export interface ServiceTokens {
  /** The development credential for any tenant. Never with OIDC. */
  ingest: string | undefined
  ingestTokens: Record<string, string>
  installer: string
}

/** The tokens to use: configured values, or the development defaults only when dev login is in use (no OIDC issuer). */
export const resolveServiceTokens = (
  { oidc, ingest, ingestTokens, installer }: {
    oidc: boolean
    ingest: Option.Option<string>
    ingestTokens: Option.Option<string>
    installer: Option.Option<string>
  }
): ServiceTokens | MissingServiceTokens => {
  const parsed = Option.match(ingestTokens, { onNone: () => ({}), onSome: (raw) => parseIngestTokens(raw) })
  const installerUnusable = Option.isNone(installer) || installer.value.trim() === "" ||
    installer.value === DEV_INSTALLER_TOKEN
  const missing = [
    // With OIDC only per-tenant credentials exist: the credential tied to no tenant is not mounted at all.
    ...(oidc && (parsed === undefined || Object.keys(parsed).length === 0) ? ["INGEST_TOKENS"] : []),
    ...(!oidc && parsed === undefined ? ["INGEST_TOKENS"] : []),
    ...(oidc && installerUnusable ? ["INSTALLER_TOKEN"] : [])
  ]
  if (missing.length > 0 || parsed === undefined) return new MissingServiceTokens({ missing })
  return {
    ingest: oidc ? undefined : Option.getOrElse(ingest, () => DEV_INGEST_TOKEN),
    ingestTokens: parsed,
    installer: Option.getOrElse(installer, () => DEV_INSTALLER_TOKEN)
  }
}
