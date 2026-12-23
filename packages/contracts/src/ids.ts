import { Schema } from "effect"

// Shapes the other contract files build on. Kept apart so `views.ts` can import them without a cycle through `index.ts`.

export const ClassificationSchema = Schema.Literals(["public", "internal", "confidential", "restricted"])
export type Classification = typeof ClassificationSchema.Type

/** How far an agent is trusted. Policy names `low_trust`, so any other word must fail and not pass for more trust. */
export const RiskTierSchema = Schema.Literals(["standard", "low_trust"])

// Branded ids, so a run id cannot be taken for a tenant, a job or an approval. They brand the stored shapes the control
// API owns (`Run`, `Approval`); what the runtime reports (`RunUpdate`, `ApprovalRecord`, `RunEvent`) stays plain strings,
// so the runtime and the workflow need no brand. The control API brands at its edge by decoding: `RunIdSchema.make(s)`
// checks and brands in one step, with no cast.
export const RunIdSchema = Schema.NonEmptyString.pipe(Schema.brand("RunId"))
export const TenantIdSchema = Schema.NonEmptyString.pipe(Schema.brand("TenantId"))
export const JobIdSchema = Schema.NonEmptyString.pipe(Schema.brand("JobId"))
export const ApprovalIdSchema = Schema.NonEmptyString.pipe(Schema.brand("ApprovalId"))
export type RunId = typeof RunIdSchema.Type
export type TenantId = typeof TenantIdSchema.Type
export type JobId = typeof JobIdSchema.Type
export type ApprovalId = typeof ApprovalIdSchema.Type
