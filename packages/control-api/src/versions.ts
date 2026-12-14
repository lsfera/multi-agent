import { type AgentSpec, AgentSpecSchema, specHash } from "@agent-platform/arc-llm"
import { canonicalHash, ClassificationSchema } from "@agent-platform/arc-runtime"
import { type AgentTest, AgentTestSchema, TenantIdSchema } from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { Unavailable } from "./errors"
import { type Job, jobHash, JobSchema } from "./jobs"
import type { DefinitionVersion, StoredVersion } from "./store"
import type { ApiIntegration, DefinitionKind } from "./types"

// Every agent, job and integration the platform is given is kept under the hash of its content: written once, never
// changed or removed. The tables that name them only point at the current one, so what ran or was admitted can be read
// again after the name has gone or come back with something else.

/** What decides how an integration behaves (see `integrationVersion`). */
export type IntegrationContent = Pick<ApiIntegration, "id" | "baseUrl" | "subscription" | "tools">

/** What a manager admits and every run of the job must use. The job's version holds its input and its test. */
export interface Release {
  job: string
  agent?: string
  integrations?: Readonly<Record<string, string>>
}

/** A version, whose content has the type its kind says. */
export type Version =
  | { kind: "agent"; hash: string; name: string; content: AgentSpec }
  | { kind: "job"; hash: string; name: string; content: Job }
  | { kind: "integration"; hash: string; name: string; content: IntegrationContent }
  | { kind: "release"; hash: string; name: string; content: Release }
  | { kind: "test"; hash: string; name: string; content: AgentTest }
export type ReleaseVersion = Extract<Version, { kind: "release" }>

const ParameterSchema = Schema.Struct({
  name: Schema.String,
  in: Schema.Literals(["path", "query", "body"]),
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  required: Schema.Boolean,
  enum: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String)
})
const IntegrationContentSchema = Schema.Struct({
  id: Schema.String,
  baseUrl: Schema.String,
  subscription: Schema.optional(Schema.Struct({ header: Schema.String, secret: Schema.String })),
  tools: Schema.Array(Schema.Struct({
    name: Schema.String,
    operationId: Schema.String,
    path: Schema.String,
    description: Schema.String,
    classification: ClassificationSchema,
    capability: Schema.String,
    parameters: Schema.Array(ParameterSchema),
    method: Schema.optional(Schema.Literals(["GET", "POST"])),
    amountParam: Schema.optional(Schema.String)
  }))
})
const ReleaseSchema = Schema.Struct({
  job: Schema.String,
  agent: Schema.optional(Schema.String),
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.String))
})

const stored = {
  tenant: TenantIdSchema,
  hash: Schema.String,
  name: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String
}
/** A stored version read as a typed value (see `typedVersion`): content of the wrong shape is an error, not a lie of the type. */
export const StoredVersionSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("agent"), content: AgentSpecSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("job"), content: JobSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("integration"), content: IntegrationContentSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("release"), content: ReleaseSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("test"), content: AgentTestSchema, ...stored })
])

export const agentVersion = (spec: AgentSpec): Version => ({
  kind: "agent",
  hash: specHash(spec),
  name: spec.id,
  content: spec
})

export const jobVersion = (job: Job): Version => ({ kind: "job", hash: jobHash(job), name: job.id, content: job })

/** What decides how an integration behaves: where it calls, with which key, and every operation as described. */
export const integrationVersion = ({ id, baseUrl, subscription, tools }: IntegrationContent): Version => {
  const content: IntegrationContent = { id, baseUrl, ...(subscription ? { subscription } : {}), tools }
  return { kind: "integration", hash: canonicalHash(content), name: id, content }
}

export const releaseVersion = (jobId: string, release: Release): ReleaseVersion => ({
  kind: "release",
  hash: canonicalHash(release),
  name: jobId,
  content: release
})

/** A test of an agent, named `<agent>/<test>` among versions. */
export const testVersion = (test: AgentTest): Extract<Version, { kind: "test" }> => ({
  kind: "test",
  hash: canonicalHash(test),
  name: `${test.agentId}/${test.id}`,
  content: test
})

/**
 * Is this stored content still what its hash says? A job is hashed as admissions have always hashed it. It is checked on
 * the content as stored, before anything decodes it: decoding with a newer schema can drop what an older one allowed.
 */
export const intact = (v: { kind: DefinitionKind; hash: string; content: unknown }): boolean =>
  v.hash === (v.kind === "job" ? jobHash(v.content) : canonicalHash(v.content))

/**
 * A stored version as a typed value, for code that uses its content (not for showing it): the hash is checked on the raw
 * content first, then the content is read with today's schema, and a version it no longer fits is an error.
 */
export const typedVersion = (v: StoredVersion): Effect.Effect<DefinitionVersion, Unavailable> =>
  intact(v)
    ? Schema.decodeUnknownEffect(StoredVersionSchema)(v).pipe(Effect.mapError((cause) => new Unavailable({ cause })))
    : Effect.fail(new Unavailable({ cause: `stored ${v.kind} ${v.hash} does not match its hash` }))
