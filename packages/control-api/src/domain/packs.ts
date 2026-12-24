import { isSecretName } from "@agent-platform/arc-config"
import { type AgentSpec, AgentSpecSchema, type Skill, SkillSchema } from "@agent-platform/arc-llm"
import { Slug } from "@agent-platform/arc-mcp"
import { canonicalHash } from "@agent-platform/arc-runtime"
import type { TenantId } from "@agent-platform/contracts"
import { Option, Schema } from "effect"
import { agentLimits, jobLimits } from "./definition-rules"
import { jobId } from "./ids"
import { addressOf, type IntegrationRequest, IntegrationRequestSchema, NOT_AN_ADDRESS } from "./integration-request"
import { type Job, JobSchema, ScheduleSchema } from "./jobs"
import { unkeepable } from "./keepable"

// An agent pack: agents and all they need (APIs, skills, jobs), reviewed in git as one folder and installed as one thing
// (docs/agent-packs-plan.md). It names no tenant, no secret's value and no approval. What may differ per tenant is a
// closed list of settings, and each ends up in the part it belongs to, so it is in that part's version.

/**
 * The version of the formats an author writes: pack, agent, job, skill and API, all five as one, since a pack is read
 * whole. A beta: within it a format only gains what may be left out, and anything else is a new version
 * (docs/author-formats.md).
 */
export const PACK_FORMAT = "v1beta1"

const setting = {
  id: Slug,
  label: Schema.NonEmptyString.check(Schema.isMaxLength(100)),
  /** What the part's file says is only an example: each tenant gives its own. Absent: what the file says is the default. */
  required: Schema.optional(Schema.Boolean)
}
const PackSettingSchema = Schema.Union([
  Schema.Struct({ ...setting, kind: Schema.Literal("address"), integration: Schema.String }),
  Schema.Struct({ ...setting, kind: Schema.Literal("key"), integration: Schema.String }),
  /** Of every agent of the pack. */
  Schema.Struct({ ...setting, kind: Schema.Literal("model") }),
  Schema.Struct({ ...setting, kind: Schema.Literal("schedule"), job: Schema.String }),
  Schema.Struct({ ...setting, kind: Schema.Literal("hook_secret"), job: Schema.String }),
  Schema.Struct({ ...setting, kind: Schema.Literal("input"), job: Schema.String, field: Schema.String })
])
export type PackSetting = typeof PackSettingSchema.Type

/** More than any real pack asks for. What a pack says of itself is shown whole, so none of it is without a limit. */
const MAX_NAMES = 100
const Name = Schema.NonEmptyString.check(Schema.isMaxLength(200))
const Names = Schema.Array(Name).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_NAMES))
const NamesById = Schema.Record(Schema.String, Names).check(Schema.isPropertyNames(Name), Schema.isMaxProperties(20))
/** `pack.json`. The parts are the files beside it. */
export const PackManifestSchema = Schema.Struct({
  /** Of every file in the folder. It says how they are written, not what the pack is: it is not in the pack's hash. */
  format: Schema.Literal(PACK_FORMAT).pipe(Schema.annotateKey({
    messageMissingKey: `say which version of the formats it is written in: "format": "${PACK_FORMAT}"`
  })),
  id: Slug,
  title: Schema.NonEmptyString.check(Schema.isMaxLength(100)),
  /** For people. A pack is identified by the hash of everything in it. */
  version: Schema.NonEmptyString.check(Schema.isMaxLength(40)),
  description: Schema.NonEmptyString.check(Schema.isMaxLength(500)),
  settings: Schema.optional(Schema.Array(PackSettingSchema).check(Schema.isMaxLength(50))),
  /** What its agents use and it does not bring. */
  requires: Schema.optional(Schema.Struct({
    /** Catalog servers (mcp-catalog), each with the tools used. */
    servers: Schema.optional(NamesById),
    /** Data sources (db-catalog), each with the queries used. */
    databases: Schema.optional(NamesById),
    peers: Schema.optional(Names),
    /** Tools of an API integration the tenant already has. */
    tools: Schema.optional(Names)
  }))
})

/** A job as a pack has it: whose it is, and so its id, is only known when it is installed. */
export type PackJob = Omit<Job, "tenant" | "team">

export interface PackParts {
  readonly integrations: readonly IntegrationRequest[]
  readonly skills: readonly Skill[]
  readonly agents: readonly AgentSpec[]
  readonly jobs: readonly PackJob[]
}
export interface PackRequires {
  readonly servers: Readonly<Record<string, readonly string[]>>
  readonly databases: Readonly<Record<string, readonly string[]>>
  readonly peers: readonly string[]
  readonly tools: readonly string[]
}
/** Everything in a pack: what its hash is over, and what is kept of it as a version. */
export interface PackContent extends PackParts {
  readonly id: string
  readonly title: string
  readonly version: string
  readonly description: string
  readonly settings: readonly PackSetting[]
  readonly requires: PackRequires
}
export interface Pack extends PackContent {
  readonly hash: string
}

const { team: _team, tenant: _tenant, ...jobFields } = JobSchema.fields
const NameLists = Schema.Record(Schema.String, Schema.Array(Schema.String))
/** To read a kept pack back. What a pack must be is checked where its files are read (catalog/packs.ts). */
export const PackContentSchema = Schema.Struct({
  id: PackManifestSchema.fields.id,
  title: PackManifestSchema.fields.title,
  version: PackManifestSchema.fields.version,
  description: PackManifestSchema.fields.description,
  settings: Schema.Array(PackSettingSchema),
  requires: Schema.Struct({
    servers: NameLists,
    databases: NameLists,
    peers: Schema.Array(Schema.String),
    tools: Schema.Array(Schema.String)
  }),
  integrations: Schema.Array(IntegrationRequestSchema),
  skills: Schema.Array(SkillSchema),
  agents: Schema.Array(AgentSpecSchema),
  jobs: Schema.Array(Schema.Struct(jobFields))
})

/**
 * A pack's job as this tenant would have it. Job ids are unique across tenants (they name schedules and webhooks), so
 * the tenant is in the id.
 */
export const installedJob = (tenant: TenantId, job: PackJob): Job => ({
  ...job,
  id: jobId(`${tenant}-${job.id}`),
  tenant
})

/** The integration or job a setting belongs to; the model belongs to every agent. */
export const settingTarget = (s: PackSetting): string | undefined =>
  s.kind === "model" ? undefined : s.kind === "address" || s.kind === "key" ? s.integration : s.job

/** What the pack itself says where a setting would go. Nothing: there is no such place, or no one value. */
export const defaultOf = (parts: PackParts, s: PackSetting) => {
  switch (s.kind) {
    case "address":
      return parts.integrations.find((i) => i.id === s.integration)?.baseUrl
    case "key":
      return parts.integrations.find((i) => i.id === s.integration)?.subscription?.secret
    case "model": {
      const models = parts.agents.map(({ model: { id, provider } }) => ({ ...(provider ? { provider } : {}), id }))
      return new Set(models.map(canonicalHash)).size === 1 ? models[0] : undefined
    }
    case "schedule":
      return parts.jobs.find((j) => j.id === s.job)?.schedule
    case "hook_secret":
      return parts.jobs.find((j) => j.id === s.job)?.push?.secret
    case "input": {
      const input = parts.jobs.find((j) => j.id === s.job)?.input
      return input && Object.hasOwn(input, s.field) ? input[s.field] : undefined
    }
  }
}

const ModelChoice = Schema.Struct({ provider: Schema.NonEmptyString, id: Schema.NonEmptyString })
const strict = { onExcessProperty: "error" } as const
const NOT_A_SECRET = "give the name of a secret"

/** The parts with one setting in its place, or what is wrong with the value. */
const withSetting = (parts: PackParts, s: PackSetting, value: unknown): PackParts | string => {
  const integration = (change: (i: IntegrationRequest) => IntegrationRequest): PackParts => ({
    ...parts,
    integrations: parts.integrations.map((i) => i.id === settingTarget(s) ? change(i) : i)
  })
  const job = (change: (j: PackJob) => PackJob): PackParts | string => {
    const jobs = parts.jobs.map((j) => j.id === settingTarget(s) ? change(j) : j)
    return jobs.map(jobLimits).find((p) => p !== undefined) ?? { ...parts, jobs }
  }
  switch (s.kind) {
    case "address": {
      const address = typeof value === "string" ? addressOf(value) : undefined
      return address ? integration((i) => ({ ...i, baseUrl: address.base })) : NOT_AN_ADDRESS
    }
    case "key":
      return isSecretName(value)
        ? integration((i) => i.subscription ? { ...i, subscription: { ...i.subscription, secret: value } } : i)
        : NOT_A_SECRET
    case "model": {
      const model = Option.getOrUndefined(Schema.decodeUnknownOption(ModelChoice)(value, strict))
      if (!model) return "give the provider and the id of the model"
      const agents = parts.agents.map((a) => ({ ...a, model: { ...a.model, ...model } }))
      return agents.map(agentLimits).find((p) => p !== undefined) ?? { ...parts, agents }
    }
    case "schedule": {
      const schedule = Option.getOrUndefined(Schema.decodeUnknownOption(ScheduleSchema)(value, strict))
      if (!schedule) return "give an interval, or a cron line and its timezone, and what to do when runs overlap"
      // A pack that starts paused stays so unless the tenant says otherwise.
      return job((j) => ({
        ...j,
        schedule: { ...(j.schedule?.startPaused ? { startPaused: true } : {}), ...schedule }
      }))
    }
    case "hook_secret":
      return isSecretName(value) ? job((j) => j.push ? { ...j, push: { ...j.push, secret: value } } : j) : NOT_A_SECRET
    case "input": {
      const type = typeof defaultOf(parts, s)
      return typeof value === type
        ? job((j) => ({ ...j, input: { ...j.input, [s.field]: value as string | number | boolean } }))
        : `give a ${type}`
    }
  }
}

export interface SettingProblem {
  readonly setting: PackSetting
  readonly reason: string
}

/**
 * The parts of a pack with what a tenant chose in place, and every setting that is missing or cannot be used: its part
 * then keeps what the pack says, so that the rest can still be checked.
 */
export const applySettings = (
  pack: Pack,
  values: Readonly<Record<string, unknown>>
): { readonly parts: PackParts; readonly problems: readonly SettingProblem[] } => {
  const problems: SettingProblem[] = []
  let parts: PackParts = { integrations: pack.integrations, skills: pack.skills, agents: pack.agents, jobs: pack.jobs }
  for (const s of pack.settings) {
    if (!Object.hasOwn(values, s.id)) {
      if (s.required) problems.push({ setting: s, reason: `give a value for: ${s.label}` })
      continue
    }
    const lost = unkeepable(values[s.id])
    const next = lost ? `the value ${lost}` : withSetting(parts, s, values[s.id])
    if (typeof next === "string") problems.push({ setting: s, reason: next })
    else parts = next
  }
  return { parts, problems }
}

/** In the order they would be made: what an agent uses before it, the members of a team before their lead. */
export const inOrder = (agents: readonly AgentSpec[]): readonly AgentSpec[] => [
  ...agents.filter((a) => !a.team),
  ...agents.filter((a) => a.team)
]
