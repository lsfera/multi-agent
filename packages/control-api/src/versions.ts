import { type AgentSpec, specHash } from "@agent-platform/arc-llm"
import { canonicalHash } from "@agent-platform/arc-runtime"
import { type Job, jobHash } from "./jobs"
import type { ApiIntegration, DefinitionKind } from "./types"

// Every agent, job and integration the platform is given is kept under the hash of its content: written once, never
// changed or removed. The tables that name them only point at the current one, so what ran or was admitted can be read
// again after the name has gone or come back with something else.

export interface Version {
  kind: DefinitionKind
  hash: string
  name: string
  content: unknown
}

export const agentVersion = (spec: AgentSpec): Version => ({
  kind: "agent",
  hash: specHash(spec),
  name: spec.id,
  content: spec
})

export const jobVersion = (job: Job): Version => ({ kind: "job", hash: jobHash(job), name: job.id, content: job })

/** What decides how an integration behaves: where it calls, with which key, and every operation as described. */
export const integrationVersion = (
  { id, baseUrl, subscription, tools }: Pick<ApiIntegration, "id" | "baseUrl" | "subscription" | "tools">
): Version => {
  const content = { id, baseUrl, ...(subscription ? { subscription } : {}), tools }
  return { kind: "integration", hash: canonicalHash(content), name: id, content }
}

/** What a manager admits and every run of the job must use. The job's version holds its input and its test. */
export interface Release {
  job: string
  agent?: string
  integrations?: Readonly<Record<string, string>>
}

export const releaseVersion = (jobId: string, release: Release): Version => ({
  kind: "release",
  hash: canonicalHash(release),
  name: jobId,
  content: release
})

/** Is this stored content still what its hash says? A job is hashed as admissions have always hashed it. */
export const intact = (v: Pick<Version, "kind" | "hash" | "content">): boolean =>
  v.hash === (v.kind === "job" ? jobHash(v.content as Job) : canonicalHash(v.content))
