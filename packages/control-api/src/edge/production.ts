import { Data } from "effect"

/**
 * A deployment with sign-in through OIDC is not a demo, so it must not start on the demo's defaults: without a database
 * the store is in memory (gone at a restart, and not shared by a second instance), and without Temporal runs are only
 * recorded, never run. Either would start without a sound and fail later.
 */
export class MissingProductionSettings extends Data.TaggedError("MissingProductionSettings")<{
  missing: readonly string[]
}> {
  override get message() {
    return `OIDC_ISSUER is set, so ${
      this.missing.join(" and ")
    } must be set too (a deployment does not run in memory or on the recording controller)`
  }
}

/** Nothing when the settings fit the deployment, else what is missing. Without OIDC (development), or with sample data, nothing is required. */
export const requireProduction = (
  { oidc, database, temporal, sample }: { oidc: boolean; database: boolean; temporal: boolean; sample: boolean }
): MissingProductionSettings | undefined => {
  // Sample data is the explicit switch for a demo or a test (the console's OIDC e2e runs on it): its runs have no workflow.
  const missing = oidc && !sample
    ? [...(database ? [] : ["DATABASE_URL"]), ...(temporal ? [] : ["TEMPORAL_ADDRESS"])]
    : []
  return missing.length > 0 ? new MissingProductionSettings({ missing }) : undefined
}
