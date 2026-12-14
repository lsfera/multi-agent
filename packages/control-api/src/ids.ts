import { ApprovalIdSchema, JobIdSchema, RunIdSchema, TenantIdSchema } from "@agent-platform/contracts"

// Ids that our own code just produced or wrote down (a generated run id, a demo tenant, a test fixture). Each checks the
// value and brands it; an empty one throws, since it is a mistake in the code, not input. Anything that arrives from
// outside is decoded with the schemas instead (see `parse`), where a bad one is a typed failure.
export const runId = (s: string) => RunIdSchema.make(s)
export const tenantId = (s: string) => TenantIdSchema.make(s)
export const jobId = (s: string) => JobIdSchema.make(s)
export const approvalId = (s: string) => ApprovalIdSchema.make(s)
