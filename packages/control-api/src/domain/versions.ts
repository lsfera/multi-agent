import { type Peer, PeerSchema } from "@agent-platform/arc-a2a/peers"
import { type Source, SourceSchema } from "@agent-platform/arc-db"
import { type AgentSpec, AgentSpecSchema, type Skill, SkillSchema, specHash } from "@agent-platform/arc-llm"
import { type CatalogContent, CatalogContentSchema } from "@agent-platform/arc-mcp"
import { canonicalHash, ClassificationSchema } from "@agent-platform/arc-runtime"
import {
  type AgentTest,
  AgentTestSchema,
  ApiIntegrationSchema,
  ApiToolSchema,
  TenantIdSchema
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import type { DefinitionVersion, StoredVersion } from "../store/store"
import { Unavailable } from "./errors"
import { type Job, jobHash, JobSchema } from "./jobs"
import { type Pack, type PackContent, PackContentSchema } from "./packs"
import type { ApiIntegration, DefinitionKind } from "./types"

// Every agent, job and integration the platform is given is kept under the hash of its content: written once, never
// changed or removed. So are the data sources and catalog servers a release reads: they live in git, and a copy here
// keeps what an admitted release read readable after the repository has moved on. The tables that name them only point at the current one, so what ran or was admitted can be read
// again after the name has gone or come back with something else.

/** What decides how an integration behaves (see `integrationVersion`). */
export type IntegrationContent = Pick<ApiIntegration, "id" | "baseUrl" | "subscription" | "tools">

/**
 * What a manager admits and every run of the job must use. The job's version holds its input and its test.
 * `integrations` holds the version of every source of the agent's tools, by id: saved API integrations, data sources
 * and catalog servers (the name is older than the last two, and runs under way carry it).
 */
export interface Release {
  job: string
  agent?: string
  integrations?: Readonly<Record<string, string>>
  /** For a lead: the same for each member of its team. */
  team?: Readonly<Record<string, { agent?: string; integrations?: Readonly<Record<string, string>> }>>
}

/** A version, whose content has the type its kind says. */
export type Version =
  | { kind: "agent"; hash: string; name: string; content: AgentSpec }
  | { kind: "job"; hash: string; name: string; content: Job }
  | { kind: "integration"; hash: string; name: string; content: IntegrationContent }
  | { kind: "release"; hash: string; name: string; content: Release }
  | { kind: "test"; hash: string; name: string; content: AgentTest }
  | { kind: "data_source"; hash: string; name: string; content: Source }
  | { kind: "catalog_entry"; hash: string; name: string; content: CatalogContent }
  | { kind: "skill"; hash: string; name: string; content: Skill }
  | { kind: "peer"; hash: string; name: string; content: Peer }
  | { kind: "pack"; hash: string; name: string; content: PackContent }
export type ReleaseVersion = Extract<Version, { kind: "release" }>

// The saved integration's own schemas, so a stored version reads back with every field it was saved with.
const IntegrationContentSchema = Schema.Struct({
  id: Schema.String,
  baseUrl: Schema.String,
  subscription: ApiIntegrationSchema.fields.subscription,
  tools: Schema.Array(ApiToolSchema)
})
const ReleaseSchema = Schema.Struct({
  job: Schema.String,
  agent: Schema.optional(Schema.String),
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  team: Schema.optional(Schema.Record(
    Schema.String,
    Schema.Struct({
      agent: Schema.optional(Schema.String),
      integrations: Schema.optional(Schema.Record(Schema.String, Schema.String))
    })
  ))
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
  Schema.Struct({ kind: Schema.Literal("test"), content: AgentTestSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("data_source"), content: SourceSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("catalog_entry"), content: CatalogContentSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("skill"), content: SkillSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("peer"), content: PeerSchema, ...stored }),
  Schema.Struct({ kind: Schema.Literal("pack"), content: PackContentSchema, ...stored })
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

/** A skill as reviewed. Its name is kept apart from a source's, which may share its id: `skill:<id>`. */
export const skillVersion = (skill: Skill): Version => ({
  kind: "skill",
  hash: canonicalHash(skill),
  name: `skill:${skill.id}`,
  content: skill
})

/** A peer, of peer-catalog/ or added in the console: where it is called, with which secret, and what it is said to do. */
export const peerVersion = (peer: Peer): Version => ({
  kind: "peer",
  hash: canonicalHash(peer),
  name: `peer:${peer.id}`,
  content: peer
})

/** An agent pack, as read from git or from an uploaded file: its hash is the pack's. */
export const packVersion = ({ hash, ...content }: Pack): Version => ({
  kind: "pack",
  hash,
  name: content.id,
  content
})

/** A data source as reviewed in db-catalog/: its queries are what its tools run. */
export const dataSourceVersion = (source: Source): Version => ({
  kind: "data_source",
  hash: canonicalHash(source),
  name: source.id,
  content: source
})

/** A catalog server as reviewed: its hash is the one grants are bound to. */
export const catalogEntryVersion = (content: CatalogContent): Version => ({
  kind: "catalog_entry",
  hash: canonicalHash(content),
  name: content.entry.id,
  content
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
    ? Schema.decodeUnknownEffect(StoredVersionSchema)(v).pipe(
      Effect.mapError((cause) => new Unavailable({ cause, lasting: true }))
    )
    : Effect.fail(new Unavailable({ cause: `stored ${v.kind} ${v.hash} does not match its hash`, lasting: true }))
