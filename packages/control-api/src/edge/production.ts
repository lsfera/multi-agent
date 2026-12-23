import { Data } from "effect"

/**
 * A deployment with sign-in through OIDC is not a demo, so it must not start on the demo's defaults: without a database
 * the store is in memory (gone at a restart, and not shared by a second instance), without Temporal runs are only
 * recorded, never run, and with a Temporal anyone may call, whoever reaches it can approve any tenant's runs. Each would
 * start without a sound and fail later. That the server itself turns strangers away is asked of it (`requireGuarded`).
 */
export class MissingProductionSettings extends Data.TaggedError("MissingProductionSettings")<{
  missing: readonly string[]
}> {
  override get message() {
    return `OIDC_ISSUER is set, so this is a deployment, and it needs: ${this.missing.join("; ")}`
  }
}

export interface ProductionSettings {
  readonly oidc: boolean
  readonly sample: boolean
  readonly database: boolean
  readonly temporal: boolean
  /** Whether each tenant has a Temporal namespace, a credential is there, and it is sent over TLS. */
  readonly namespaces: boolean
  readonly credential: boolean
  readonly tls: boolean
}

const NEEDED: ReadonlyArray<readonly [keyof ProductionSettings, string]> = [
  ["database", "DATABASE_URL"],
  ["temporal", "TEMPORAL_ADDRESS"],
  ["namespaces", "TEMPORAL_NAMESPACE with {tenant} in it"],
  ["credential", "the secret \"temporal\", this API's credential for Temporal"],
  ["tls", "TLS to Temporal (TEMPORAL_TLS is off)"]
]

/** Sample data is the explicit switch for a demo or a test (the console's OIDC e2e runs on it): its runs have no workflow. */
export const isProduction = (s: Pick<ProductionSettings, "oidc" | "sample">) => s.oidc && !s.sample

/** Nothing when the settings fit the deployment, else what is missing. Without OIDC (development), or with sample data, nothing is required. */
export const requireProduction = (settings: ProductionSettings): MissingProductionSettings | undefined => {
  const missing = isProduction(settings) ? NEEDED.filter(([key]) => !settings[key]).map(([, name]) => name) : []
  return missing.length > 0 ? new MissingProductionSettings({ missing }) : undefined
}
