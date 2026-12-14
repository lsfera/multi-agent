import { Data, Option } from "effect"

// The internal ingest endpoints and the installer endpoints are guarded by shared secrets. The repo ships well-known
// development values so dev login works with no setup; they must never guard a deployment that uses OIDC.

export const DEV_INGEST_TOKEN = "dev-ingest"
export const DEV_INSTALLER_TOKEN = "dev-installer"

/** OIDC is configured but a service token is unset, empty or a public development value: /internal or /installer would be guarded by a guessable secret. */
export class MissingServiceTokens extends Data.TaggedError("MissingServiceTokens")<{ missing: readonly string[] }> {
  override get message() {
    return `OIDC_ISSUER is set, so ${
      this.missing.join(" and ")
    } must be set to a private value (not empty, not the development default)`
  }
}

/** The tokens to use: configured values, or the development defaults only when dev login is in use (no OIDC issuer). */
export const resolveServiceTokens = (
  { oidc, ingest, installer }: { oidc: boolean; ingest: Option.Option<string>; installer: Option.Option<string> }
): { ingest: string; installer: string } | MissingServiceTokens => {
  const unusable = (v: Option.Option<string>, dev: string) =>
    Option.isNone(v) || v.value.trim() === "" || v.value === dev
  const missing = [
    ...(oidc && unusable(ingest, DEV_INGEST_TOKEN) ? ["INGEST_TOKEN"] : []),
    ...(oidc && unusable(installer, DEV_INSTALLER_TOKEN) ? ["INSTALLER_TOKEN"] : [])
  ]
  return missing.length > 0
    ? new MissingServiceTokens({ missing })
    : {
      ingest: Option.getOrElse(ingest, () => DEV_INGEST_TOKEN),
      installer: Option.getOrElse(installer, () => DEV_INSTALLER_TOKEN)
    }
}
