import { Schema } from "effect"
import { ClassificationSchema, JobIdSchema, TenantIdSchema } from "./ids"
import { ExpectationsSchema, TestEndSchema } from "./tests"

// What the control API answers to the console, as Schemas: the API's types are derived from them (control-api
// `types.ts`) and the console decodes every answer against them, so shape and check cannot drift.

/** An array the program may build and change, as the hand-written types had it. */
const list = <S extends Schema.Top>(item: S) => Schema.mutable(Schema.Array(item))

const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
const Ok = Schema.Struct({ ok: Schema.Literal(true) })

// ---- Who is asking ----

export const roleNames = ["approver", "operator", "tenant_admin", "manager"] as const
export const RoleSchema = Schema.Literals(roleNames)
export const UserSchema = Schema.Struct({
  id: Schema.String,
  tenant: TenantIdSchema,
  roles: list(RoleSchema),
  displayName: Schema.String,
  /** One of those who run the platform: may see the installation's dashboard. It gives nothing else, in no tenant. */
  installation: Schema.optional(Schema.Boolean)
})
const Whole = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
/**
 * The most one tool call may move, in whole units of the tool's currency. No approval lifts it. A tenant admin sets it,
 * or turns it off (`amountCapped: false`, the number kept); a tenant that never did is capped at this default.
 */
export const DEFAULT_AMOUNT_CAP = 1000
export const AmountCapSchema = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER)
)
export const TenantSettingsSchema = Schema.Struct({
  tenant: TenantIdSchema,
  separationOfDuties: Schema.Boolean,
  amountCapped: Schema.Boolean,
  amountCap: AmountCapSchema
})
/** What the console's page of a tenant's settings shows. */
export const SettingsViewSchema = Schema.Struct({
  ...TenantSettingsSchema.fields,
  /**
   * The tenant has a chat channel that is told when an approval waits. `untold`: how many wait that it should have been
   * told of by now and was not, `since` when the first was asked for. Absent: it has none.
   */
  channel: Schema.optional(Schema.Struct({ untold: Whole, since: Schema.optional(Schema.String) }))
})
/**
 * A tenant that is being moved to another installation (`paused` where it leaves, `arriving` where it goes), or that
 * works elsewhere now (`moved`, `to` its address).
 */
export const TenantMoveSchema = Schema.Struct({
  state: Schema.Literals(["paused", "arriving", "moved"]),
  since: Schema.String,
  to: Schema.optional(Schema.String)
})
export const MeSchema = Schema.Struct({
  user: UserSchema,
  settings: TenantSettingsSchema,
  /** Absent: the tenant is at work here. */
  move: Schema.optional(TenantMoveSchema)
})

// ---- Dashboards ----

/** The last 24 hours by the hour; 7, 30 or 90 days by the day; 12 months by the month. */
export const DashboardPeriodSchema = Schema.Literals(["24h", "7d", "30d", "90d", "12m"])
/** What some runs add up to. */
const tally = {
  /** How many ended how: by their outcome, and `open` for those still going. */
  ends: Schema.Record(Schema.String, Whole),
  /** From start to end, in seconds, what a run waited included: half were faster than the median, 95 of 100 than `p95`. */
  seconds: Schema.optional(Schema.Struct({ median: Schema.Number, p95: Schema.Number })),
  /** Of the runs that have ended. */
  inputTokens: Whole,
  outputTokens: Whole
}
export const TallySchema = Schema.Struct(tally)
const ApprovalTallySchema = Schema.Struct({
  asked: Whole,
  approved: Whole,
  rejected: Whole,
  /** Nobody decided before the run was over. */
  expired: Whole,
  /** The median time to a decision. */
  seconds: Schema.optional(Schema.Number)
})
const NamedTallySchema = Schema.Struct({ ...tally, id: Schema.String })
/** What runs came to over a period. */
const past = {
  period: DashboardPeriodSchema,
  step: Schema.Literals(["hour", "day", "month"]),
  /** One for each step, the one under way being the last. `at` is when it began. */
  slots: list(Schema.Struct({ ...tally, at: Schema.String, approvals: ApprovalTallySchema })),
  total: Schema.Struct({ ...tally, approvals: ApprovalTallySchema }),
  /** Runs that started before this may still lack their times and tokens, as they are still being counted. */
  completeFrom: Schema.optional(Schema.String)
}
export const PastSchema = Schema.Struct(past)
/** A tenant's. Numbers and the names of jobs, agents and models: nothing of any run. */
export const DashboardSchema = Schema.Struct({
  ...past,
  /** The busiest first. An empty id: the runs of no job, as a trial of an agent. */
  jobs: list(NamedTallySchema),
  /** A team's members count here, each as a run of its agent. */
  agents: list(NamedTallySchema),
  models: list(Schema.Struct({
    provider: Schema.String,
    model: Schema.String,
    calls: Whole,
    inputTokens: Whole,
    outputTokens: Whole
  }))
})
/** What is going now. A team counts once. */
const going = {
  atWork: Whole,
  queued: Whole,
  waitingApproval: Whole,
  waitingInput: Whole,
  /** Since when the longest wait for a turn lasts. */
  queuedSince: Schema.optional(Schema.String)
}
/** How many may be at work at once, when there is a limit. */
const limit = Schema.optional(Whole)
export const DashboardNowSchema = Schema.Struct({
  ...going,
  limit,
  /** Since when the longest wait for an approval lasts. */
  approvalSince: Schema.optional(Schema.String)
})
/**
 * What the runs of every tenant came to, for whoever runs the platform. The names of tenants and numbers: no run, no
 * person, and no name of a job, an agent or a model.
 */
export const InstallationSchema = Schema.Struct({
  ...past,
  /** Every tenant, the busiest first. */
  tenants: list(NamedTallySchema)
})
/** What the installation has going now. The same holds of it. */
export const InstallationNowSchema = Schema.Struct({
  total: Schema.Struct(going),
  /** Every tenant, by its name. `pool`: whose machines work for it; none for a tenant that the settings do not name. */
  tenants: list(Schema.Struct({ ...going, limit, id: Schema.String, pool: Schema.optional(Schema.String) })),
  /**
   * The groups of worker machines. `busiest`: the tenant whose workers have the most runs to do something for, a team's
   * members and those that no worker has taken up yet included. It is the number that a group of machines follows.
   */
  pools: list(Schema.Struct({
    id: Schema.String,
    tenants: Whole,
    busiest: Schema.optional(Schema.Struct({ id: Schema.String, atWork: Whole }))
  })),
  /** The machines that have installed tool servers, and when each was last heard. `away`: for longer than it should be. */
  machines: list(Schema.Struct({
    id: Schema.String,
    tenants: Whole,
    heardAt: Schema.String,
    away: Schema.Boolean
  })),
  /** Tenants that are being moved, or have moved and left their data here. */
  moves: list(Schema.Struct({
    id: Schema.String,
    state: Schema.Literals(["paused", "arriving", "opening", "moved"]),
    since: Schema.String
  })),
  /** Events that could not be delivered, tried again now and then. */
  undelivered: Whole,
  /**
   * Tenants whose chat channel was not told of approvals that wait, as it should have been by now: how many, and since
   * when the first waits. Absent: none.
   */
  channels: Schema.optional(list(Schema.Struct({ id: Schema.String, untold: Whole, since: Schema.String })))
})
export type DashboardPeriod = typeof DashboardPeriodSchema.Type
export type Tally = typeof TallySchema.Type
export type Past = typeof PastSchema.Type
export type Dashboard = typeof DashboardSchema.Type
export type DashboardNow = typeof DashboardNowSchema.Type
export type Installation = typeof InstallationSchema.Type
export type InstallationNow = typeof InstallationNowSchema.Type

/** How the console signs in: told by the API before anyone is signed in. */
export const OidcConfigSchema = Schema.Struct({
  clientId: Schema.String,
  authorizationEndpoint: Schema.String,
  tokenEndpoint: Schema.String
})
export const AuthConfigSchema = Schema.Union([
  Schema.Struct({ mode: Schema.Literal("dev") }),
  Schema.Struct({ mode: Schema.Literal("oidc"), ...OidcConfigSchema.fields })
])
export const DevUsersSchema = list(UserSchema)
export const DevLoginSchema = Schema.Struct({ token: Schema.String })

// ---- Small answers ----

export const OkSchema = Ok
export const StartedRunSchema = Schema.Struct({ runId: Schema.String })
export const PausedSchema = Schema.Struct({ ok: Schema.Literal(true), paused: Schema.Boolean })
export const TriedToolSchema = Schema.Struct({ result: Schema.Unknown })

// ---- Agents ----

export const ToolInfoSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  sideEffect: Schema.Literals(["none", "read", "write"]),
  classification: Schema.String,
  capability: Schema.String,
  idempotent: Schema.optional(Schema.Boolean),
  atMostOnce: Schema.optional(Schema.Boolean),
  /** Arguments the reviewed entry sets on every call. */
  fixed: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  summaryFields: Schema.optional(list(Schema.String)),
  amountField: Schema.optional(Schema.String)
})
export const AgentSchema = Schema.Struct({
  id: Schema.String,
  tenant: TenantIdSchema,
  name: Schema.String,
  description: Schema.String,
  riskTier: Schema.String,
  capabilities: list(Schema.String),
  tools: list(ToolInfoSchema),
  specHash: Schema.optional(Schema.String),
  /** It talks with a person: starting it takes a first message, and it may ask for more. */
  conversation: Schema.optional(Schema.Boolean),
  /** The version of each API integration the worker serves the agent with. */
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  /** The agents it may hand tasks to. Set: it is a lead. */
  team: Schema.optional(Schema.Array(Schema.String)),
  /** The agents elsewhere it may ask. */
  peers: Schema.optional(Schema.Array(Schema.String)),
  skills: Schema.optional(Schema.Array(Schema.String)),
  /** "console": made in the console rather than in git. */
  source: Schema.optional(Schema.Literal("console")),
  limits: Schema.Struct({ maxSteps: Schema.Number, approvalTimeoutMs: Schema.Number })
})
export const AgentsSchema = list(AgentSchema)

/** What a console agent says: the shape of an agent's file in git. */
export const AgentSpecDataSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  riskTier: Schema.String,
  conversation: Schema.optional(Schema.Boolean),
  instructions: Schema.String,
  tools: Schema.Array(Schema.String),
  skills: Schema.optional(Schema.Array(Schema.String)),
  team: Schema.optional(Schema.Array(Schema.String)),
  peers: Schema.optional(Schema.Array(Schema.String)),
  output: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literals(["string", "number", "boolean"]),
      description: Schema.String,
      enum: Schema.optional(Schema.Array(Schema.String)),
      required: Schema.optional(Schema.Boolean)
    })
  ),
  limits: Schema.Struct({
    maxSteps: Schema.Number,
    approvalTimeoutMs: Schema.Number,
    inputTimeoutMs: Schema.optional(Schema.Number),
    maxTotalTokens: Schema.optional(Schema.Number),
    maxRepairs: Schema.optional(Schema.Number)
  }),
  model: Schema.Struct({
    provider: Schema.optional(Schema.String),
    id: Schema.String,
    maxTokens: Schema.optional(Schema.Number),
    effort: Schema.optional(Schema.Literals(["low", "medium", "high", "xhigh", "max"]))
  })
})

/** Where a pack came from: reviewed in git, or a file this tenant uploaded, which nobody reviewed there. */
export const PackOriginSchema = Schema.Literals(["git", "file"])
/** The installed pack a definition is a part of: it is changed through the pack, not by hand. */
export const PartOfPackSchema = Schema.Struct({ id: Schema.String, title: Schema.String, origin: PackOriginSchema })

/** An agent made in the console. `ready`: a worker has picked up this version. */
export const SavedAgentSchema = Schema.Struct({
  id: Schema.String,
  spec: AgentSpecDataSchema,
  version: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String,
  /** The last time it was saved again. */
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String),
  ready: Schema.Boolean,
  pack: Schema.optional(PartOfPackSchema)
})

/**
 * A tool an agent may be given: an operation of a saved API integration, a query of one of the tenant's data sources
 * or a tool granted of a catalog server. `writes`: it changes something. `source` and `sourceId`: where it comes from.
 */
export const ToolChoiceSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  classification: Schema.String,
  writes: Schema.optional(Schema.Boolean),
  source: Schema.Literals(["api", "database", "catalog"]),
  sourceId: Schema.String
})

/**
 * A skill an agent of the tenant may be given. `origin`: reviewed in git, or written in the console, which is the only
 * kind it can change. `usedBy`: the agents that name it.
 */
export const SkillViewSchema = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  text: Schema.String,
  origin: Schema.Literals(["git", "console"]),
  version: Schema.String,
  usedBy: list(Schema.String),
  createdBy: Schema.optional(Schema.String),
  updatedBy: Schema.optional(Schema.String),
  pack: Schema.optional(PartOfPackSchema)
})

/**
 * A skill a release reads, as a manager looks at it before admitting: its text now and, where it was admitted with
 * another, that one. `removed`: admitted, and no longer read.
 */
export const JobSkillSchema = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["read", "added", "changed", "removed"]),
  text: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  previous: Schema.optional(Schema.Struct({ description: Schema.String, text: Schema.String }))
})

/** What the console's forms start from (see definitions.ts). */
export const DefinitionsViewSchema = Schema.Struct({
  agents: list(SavedAgentSchema),
  /** Every agent a job may name. */
  agentIds: list(Schema.String),
  /** Those of them that talk with a person, wherever they were made. */
  chatAgentIds: list(Schema.String),
  /** What an agent may be given. */
  tools: list(ToolChoiceSchema),
  skills: list(SkillViewSchema),
  canCreate: Schema.Boolean,
  /** The agents elsewhere an agent may be given (peer-catalog, and scopes.json `peers`). */
  peers: list(Schema.Struct({
    id: Schema.String,
    description: Schema.String,
    host: Schema.String,
    classification: Schema.String
  })),
  /** Who a job made here may let call it over A2A (scopes.json `a2aClients`). */
  a2aClients: list(Schema.String),
  /** The secrets a webhook of a job made here may be checked with (scopes.json `hookSecrets`). */
  hookSecrets: list(Schema.String),
  /** May run an agent as a trial (`agents/try`). */
  canTry: Schema.Boolean
})

/** One version in the history of a name. */
export const VersionInfoSchema = Schema.Struct({
  hash: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String
})

// ---- Jobs ----

/** Which roles may do what with an admitted job. */
export const JobGrantsSchema = Schema.Struct({ view: list(RoleSchema), edit: list(RoleSchema), run: list(RoleSchema) })
export const AdmissionStatusSchema = Schema.Literals(["not_admitted", "admitted", "stale"])
export const JobVersionsSchema = Schema.Struct({
  release: Schema.optional(Schema.String),
  job: Schema.String,
  agent: Schema.optional(Schema.String),
  integrations: Schema.optional(Schema.Record(Schema.String, Schema.String))
})
/** How the latest test of the release in force went. `problems`: what did not match, in words. */
export const ReleaseTestViewSchema = Schema.Struct({
  runId: Schema.String,
  by: Schema.String,
  at: Schema.String,
  result: Schema.Literals(["running", "pass", "fail", "would_write"]),
  problems: Schema.optional(list(Schema.String))
})
// ---- Tests kept from runs ----

const Count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))
/** How the runs of one test went against one version of its agent. */
export const TestResultsSchema = Schema.Struct({
  passed: Count,
  failed: Count,
  running: Count,
  /** The latest runs, newest first. */
  latest: list(Schema.Struct({
    runId: Schema.String,
    at: Schema.String,
    by: Schema.String,
    result: Schema.Literals(["running", "pass", "fail"]),
    problems: Schema.optional(list(Schema.String))
  }))
})
export const AgentTestViewSchema = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  version: Schema.String,
  fromRun: Schema.String,
  createdBy: Schema.String,
  createdAt: Schema.String,
  input: Schema.Record(Schema.String, Scalar),
  ends: TestEndSchema,
  expect: ExpectationsSchema,
  /** How much it answers from: calls, replies. */
  calls: Count,
  replies: Count,
  results: TestResultsSchema
})
export const AgentTestsViewSchema = Schema.Struct({
  agentId: Schema.String,
  /** The version the worker serves, which the results are for. None when no worker serves the agent. */
  version: Schema.optional(Schema.String),
  tests: list(AgentTestViewSchema),
  canWrite: Schema.Boolean,
  canRun: Schema.Boolean
})
export const KeptTestSchema = Schema.Struct({ id: Schema.String, version: Schema.String })
export const StartedRunsSchema = Schema.Struct({ runIds: list(Schema.String) })

export const JobViewSchema = Schema.Struct({
  id: JobIdSchema,
  name: Schema.String,
  description: Schema.optional(Schema.String),
  agentId: Schema.String,
  manual: Schema.Boolean,
  /** Runs of it that may be at work at once; the others wait their turn. Absent: only the tenant's limit. */
  concurrentRuns: Schema.optional(Schema.Number),
  /** Where the definition lives: a file in git, or made in the console. */
  origin: Schema.Literals(["git", "console"]),
  pack: Schema.optional(PartOfPackSchema),
  /** Its runs use only a database login bound to this job, never a shared one. */
  ownDatabaseLogin: Schema.optional(Schema.Boolean),
  /** What every run is given, and what the agent may do: what a manager admits. */
  input: Schema.Record(Schema.String, Scalar),
  agent: Schema.optional(
    Schema.Struct({
      name: Schema.String,
      tools: list(Schema.String),
      instructions: Schema.optional(Schema.String),
      /** Agents elsewhere it sends tasks to: where each is, and what it may be sent. */
      peers: Schema.optional(
        list(
          Schema.Struct({
            id: Schema.String,
            description: Schema.optional(Schema.String),
            host: Schema.optional(Schema.String),
            classification: Schema.optional(Schema.String)
          })
        )
      ),
      /** For a lead: its members, what each may do and, when made in the console, what each is told: admitted with it. */
      team: Schema.optional(list(Schema.Struct({
        id: Schema.String,
        tools: list(Schema.String),
        instructions: Schema.optional(Schema.String)
      })))
    })
  ),
  /** What to check an answer against, when the job says. */
  test: Schema.optional(Schema.Struct({ expect: Schema.Record(Schema.String, Scalar) })),
  /** The latest test of the release in force, when it has one. */
  releaseTest: Schema.optional(ReleaseTestViewSchema),
  /** The skills its agent, and its team, may read: followed as instructions, so admitted with the rest. */
  skills: Schema.optional(list(JobSkillSchema)),
  /** May run the release as a trial against the test (`jobs/test`). */
  canTest: Schema.Boolean,
  /** May change it: made in the console, and the reader may write definitions. */
  canEdit: Schema.Boolean,
  /** The agent's tests, and how they went against the agent in this release: what a manager sees before admitting. */
  keptTests: Schema.optional(Schema.Struct({
    canRun: Schema.Boolean,
    tests: list(Schema.Struct({ id: Schema.String, name: Schema.String, passed: Count, failed: Count, running: Count }))
  })),
  /** The release a manager would admit now: the manager sends it back, so what is admitted is what was looked at. */
  release: Schema.String,
  admission: Schema.Struct({
    status: AdmissionStatusSchema,
    grants: Schema.optional(JobGrantsSchema),
    approvedBy: Schema.optional(Schema.String),
    approvedAt: Schema.optional(Schema.String),
    waivedTools: Schema.optional(list(Schema.String)),
    /** What was admitted, by hash: each can be read back. */
    versions: Schema.optional(JobVersionsSchema)
  }),
  /** The agent talks with a person: the job is started with a first message. */
  chat: Schema.Boolean,
  /** Other agents that may call it (A2A): what a manager admits. */
  a2a: Schema.optional(
    Schema.Struct({
      clients: list(Schema.String),
      input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
      ratePerMinute: Schema.Number,
      maxConcurrent: Schema.Number,
      maxStringLength: Schema.optional(Schema.Number)
    })
  ),
  /** Write tools of the agent: the ones a manager may waive approval for. */
  writeTools: list(Schema.String),
  /** Write tools that cannot be repeated safely: a person approves every call, on a schedule too. */
  atMostOnceTools: Schema.optional(list(Schema.String)),
  push: Schema.optional(
    Schema.Struct({
      format: Schema.Literals(["cloudevents", "stripe"]),
      eventType: Schema.String,
      /** The name of the secret events are checked with, never its value. */
      secret: Schema.String,
      input: Schema.Record(Schema.String, Schema.Literals(["string", "number", "boolean"])),
      ratePerMinute: Schema.Number,
      maxConcurrent: Schema.Number,
      maxStringLength: Schema.optional(Schema.Number),
      maxBodyBytes: Schema.optional(Schema.Number)
    })
  ),
  schedule: Schema.optional(Schema.Struct({
    cron: Schema.optional(Schema.String),
    every: Schema.optional(Schema.String),
    timezone: Schema.optional(Schema.String),
    overlap: Schema.String,
    /** Admitting it does not start it: someone who may edit the job resumes it. */
    startPaused: Schema.optional(Schema.Boolean),
    paused: Schema.optional(Schema.Boolean),
    nextRuns: Schema.optional(list(Schema.String)),
    lastRunAt: Schema.optional(Schema.String)
  }))
})
export const JobsSchema = list(JobViewSchema)

// ---- Keys ----

export const ScopeLevelSchema = Schema.Literals(["organization", "tenant", "team", "job"])
export const SlotViewSchema = Schema.Struct({
  slot: Schema.String,
  /** What applies here, and where it was set. Absent: nothing is bound, so anything needing it fails. */
  effective: Schema.optional(Schema.Struct({ level: ScopeLevelSchema, secret: Schema.String })),
  /** The binding made at exactly this scope, if any. */
  own: Schema.optional(Schema.Struct({
    secret: Schema.String,
    allowOverride: Schema.Boolean,
    setBy: Schema.String,
    setAt: Schema.String
  })),
  canSet: Schema.Boolean
})
export const ScopeViewSchema = Schema.Struct({
  level: Schema.Literals(["tenant", "team", "job"]),
  scopeId: Schema.String,
  slots: list(SlotViewSchema)
})
export const ConfigViewSchema = Schema.Struct({
  levels: list(ScopeLevelSchema),
  /** Secret names this tenant may bind. Never values. */
  secrets: list(Schema.String),
  scopes: list(ScopeViewSchema)
})

// ---- MCP servers ----

export const GrantPhaseSchema = Schema.Literals(["pending", "installing", "ready", "failed"])
/** What the installer of one machine has done about a grant. */
const installState = {
  steps: list(Schema.String),
  detail: Schema.optional(Schema.String),
  url: Schema.optional(Schema.String),
  /** It answers as its manifest says. */
  healthy: Schema.optional(Schema.Boolean)
}
/** As the installer says it, of one server. `revision`: the decision it is about. */
export const HostServerSchema = Schema.Struct({
  revision: Schema.Number,
  phase: Schema.Literals(["installing", "ready", "failed"]),
  ...installState
})
/** As it is shown, of one machine. */
export const HostInstallSchema = Schema.Struct({
  host: Schema.String,
  phase: GrantPhaseSchema,
  ...installState,
  /** Nothing was heard of this machine for a while. */
  away: Schema.optional(Schema.Literal(true))
})
/**
 * A tenant administrator's decision to run a catalog server, and how it stands. An installed server runs on every worker
 * machine: `phase` and what follows are of them all together, and `hosts` says it for each.
 */
export const GrantSchema = Schema.Struct({
  tenant: TenantIdSchema,
  serverId: Schema.String,
  /** The catalog entry that was reviewed. Anything else is not installed. */
  entryHash: Schema.String,
  /** The tools agents may use, a subset of the entry's. */
  tools: list(Schema.String),
  reason: Schema.String,
  grantedBy: Schema.String,
  grantedAt: Schema.String,
  desired: Schema.Literals(["installed", "removed"]),
  /** Bumped by every administrator decision, so a late report about an earlier one is refused. */
  revision: Schema.Number,
  phase: GrantPhaseSchema,
  ...installState,
  hosts: Schema.optional(list(HostInstallSchema)),
  /** Granted as a hosted server: nothing was installed for it, so the installer never sees it. */
  hosted: Schema.optional(Schema.Literal(true)),
  updatedAt: Schema.String
})
export const PluginToolInfoSchema = Schema.Struct({
  name: Schema.String,
  description: Schema.String,
  sideEffect: Schema.Literals(["none", "read", "write"]),
  /** A write that cannot be repeated safely. */
  atMostOnce: Schema.optional(Schema.Boolean),
  fixed: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  classification: Schema.String,
  capability: Schema.String,
  parameters: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.Literals(["string", "number", "boolean"]),
      description: Schema.optional(Schema.String),
      required: Schema.optional(Schema.Boolean)
    })
  )
})
/** What a catalog entry is, for review before anything runs. */
export const PluginInfoSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  publisher: Schema.String,
  description: Schema.String,
  license: Schema.String,
  version: Schema.String,
  /** What is installed, by digest. Absent for a hosted server. */
  image: Schema.optional(Schema.String),
  /** A server someone else runs: nothing is installed, and agents reach it at this address. */
  hosted: Schema.optional(Schema.Struct({ url: Schema.String })),
  /** What an installed server may reach, and its share of the machine. Absent for a hosted one. */
  confinement: Schema.optional(Schema.Struct({
    network: Schema.Literals(["closed", "open", "platform"]),
    memoryMb: Schema.Number,
    cpus: Schema.Number
  })),
  source: Schema.String,
  hash: Schema.String,
  assessment: list(Schema.String),
  secrets: list(Schema.Struct({ slot: Schema.String, description: Schema.String })),
  tools: list(PluginToolInfoSchema)
})
export const PluginViewSchema = Schema.Struct({
  ...PluginInfoSchema.fields,
  grant: Schema.optional(GrantSchema),
  /** The catalog changed since the grant: it needs a new one. */
  stale: Schema.Boolean,
  /** Agents of this tenant that declare one of its tools. */
  usedBy: list(Schema.String),
  canGrant: Schema.Boolean
})
export const PluginsSchema = list(PluginViewSchema)

// ---- API integrations: REST APIs an administrator turned into tools from their OpenAPI document ----

export const ApiParameterSchema = Schema.Struct({
  name: Schema.String,
  in: Schema.Literals(["path", "query", "body"]),
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  required: Schema.Boolean,
  enum: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String),
  /** For a body value: where it goes in the body (`line_items[0][price_data][unit_amount]`). Absent: its name. */
  field: Schema.optional(Schema.String),
  /** Sent multiplied by this: an amount in units, sent in cents, has 100. */
  scale: Schema.optional(Schema.Literals([10, 100, 1000]))
})
/** One value of a body, nested or not, which an administrator can offer to the model or fix. */
export const ApiBodyFieldSchema = Schema.Struct({
  field: Schema.String,
  type: Schema.Literals(["string", "integer", "number", "boolean"]),
  /** Needed whenever the body is sent. */
  required: Schema.Boolean,
  /** Needed whenever anything inside this group is sent. */
  neededWith: Schema.optional(Schema.String),
  enum: Schema.optional(Schema.Array(Schema.String)),
  description: Schema.optional(Schema.String)
})
export const ApiOperationSchema = Schema.Struct({
  id: Schema.String,
  method: Schema.String,
  path: Schema.String,
  summary: Schema.String,
  parameters: Schema.Array(ApiParameterSchema),
  /** Absent: a JSON body, or none. */
  encoding: Schema.optional(Schema.Literal("form")),
  /** Every single value of the body, nested ones included. */
  fields: Schema.optional(Schema.Array(ApiBodyFieldSchema)),
  /** Why it cannot be offered as a tool. */
  unsupported: Schema.optional(Schema.String)
})
/** What a document contains, before anything is chosen. */
export const ApiPreviewSchema = Schema.Struct({
  title: Schema.String,
  suggestedBaseUrl: Schema.optional(Schema.String),
  operations: Schema.Array(ApiOperationSchema)
})
export const ApiToolSchema = Schema.Struct({
  name: Schema.String,
  operationId: Schema.String,
  path: Schema.String,
  description: Schema.String,
  classification: ClassificationSchema,
  capability: Schema.String,
  parameters: Schema.Array(ApiParameterSchema),
  /** Absent: GET. Anything else changes something, and policy asks a person before each call. */
  method: Schema.optional(Schema.Literals(["GET", "POST", "PUT", "PATCH", "DELETE"])),
  /** The parameter holding the money at stake, which policy limits and approvers see. */
  amountParam: Schema.optional(Schema.String),
  /** Absent: a JSON body. */
  encoding: Schema.optional(Schema.Literal("form")),
  /** Values the administrator fixed: sent on every call, never offered to the model. */
  fixed: Schema.optional(Schema.Array(Schema.Struct({
    in: Schema.Literals(["query", "body"]),
    field: Schema.String,
    value: Schema.Union([Schema.String, Schema.Number, Schema.Boolean])
  }))),
  /** The fields of the answer the model is given. Absent: all of it. */
  keep: Schema.optional(Schema.Array(Schema.String))
})
/** A saved integration. Only what was chosen is kept; the document it came from is not. */
export const ApiIntegrationSchema = Schema.Struct({
  tenant: TenantIdSchema,
  id: Schema.String,
  title: Schema.String,
  baseUrl: Schema.String,
  /**
   * Absent: the API takes no key. The header it goes in, and the secret NAME that holds it; with a scheme, it goes in
   * `Authorization` as a bearer token or a Basic user.
   */
  subscription: Schema.optional(Schema.Struct({
    header: Schema.String,
    secret: Schema.String,
    scheme: Schema.optional(Schema.Literals(["bearer", "basic"]))
  })),
  tools: Schema.Array(ApiToolSchema),
  createdBy: Schema.String,
  createdAt: Schema.String,
  /** Absent: it is as it was made. */
  updatedBy: Schema.optional(Schema.String),
  updatedAt: Schema.optional(Schema.String)
})
/** A person's test call of one read of a saved API, as the control API asks a worker of the tenant to make it. */
export const TryOperationSchema = Schema.Struct({
  tenant: TenantIdSchema,
  integration: Schema.String,
  /** The version the person sees: one that changed meanwhile is not called. */
  version: Schema.String,
  tool: Schema.String,
  args: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite, Schema.Boolean]))
})
/** Why such a call gave no answer. */
export const TryFailureSchema = Schema.Literals([
  // The API's part.
  "refused", // it answered with a status that is no success
  "timeout",
  "unreachable",
  "too_large",
  "unreadable_answer", // not JSON, where only some of its fields are kept
  // Ours.
  "blocked_address", // inside the network, and not listed for the worker
  "no_key",
  "bad_arguments",
  "changed",
  "unanswered", // no worker took it up in time
  "failed"
])
/** What came of it: what an agent would have been given, or why there is nothing. */
export const TriedOperationSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), answer: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(false), reason: TryFailureSchema, status: Schema.optional(Schema.Finite) })
])
/** A saved integration as the console shows it. `keyPermitted` is false when the key may no longer be sent to this host. */
export const ApiIntegrationViewSchema = Schema.Struct({
  ...ApiIntegrationSchema.fields,
  keyPermitted: Schema.Boolean,
  version: Schema.String,
  /** The agents that name one of its tools: they stop working without it. */
  usedBy: list(Schema.String),
  pack: Schema.optional(PartOfPackSchema)
})
export const IntegrationsViewSchema = Schema.Struct({
  integrations: list(ApiIntegrationViewSchema),
  canCreate: Schema.Boolean,
  /** Secrets that may be used as an API key, each with the only hosts it may be sent to. Never values. */
  keys: list(Schema.Struct({ secret: Schema.String, hosts: Schema.Array(Schema.String) }))
})

// ---- Remote agents (peers): agents elsewhere that an agent here may ask over A2A ----

/** What may be sent to one, for policy. */
export const PeerClassificationSchema = Schema.Literals(["public", "internal", "confidential", "restricted"])
/** One as it is written in the console. What policy knows it as is made from its id. */
export const PeerDraftSchema = Schema.Struct({
  id: Schema.String,
  /** The address of its agent card. */
  card: Schema.String,
  /** The skill it is asked for, which its card must offer. */
  skill: Schema.String,
  /** What our agents are told it does. */
  description: Schema.String,
  classification: PeerClassificationSchema,
  /** How long a task may take before it is given up and handed to a person. */
  timeoutSeconds: Schema.Finite,
  /** The name of the secret that holds the token they gave us. Absent: it is asked without one. */
  secret: Schema.optional(Schema.String)
})
export type PeerDraft = typeof PeerDraftSchema.Type
/** `usedBy`: the agents that name it. `ready`: false when its secret may no longer be sent to its host. */
export const PeerViewSchema = Schema.Struct({
  ...PeerDraftSchema.fields,
  host: Schema.String,
  origin: Schema.Literals(["git", "console"]),
  ready: Schema.Boolean,
  version: Schema.String,
  usedBy: list(Schema.String),
  createdBy: Schema.optional(Schema.String),
  updatedBy: Schema.optional(Schema.String)
})
export type PeerView = typeof PeerViewSchema.Type
export const PeersViewSchema = Schema.Struct({
  peers: list(PeerViewSchema),
  canCreate: Schema.Boolean,
  /** Secrets that may be used as a token, each with the only hosts it may be sent to. Never values. */
  keys: list(Schema.Struct({ secret: Schema.String, hosts: Schema.Array(Schema.String) }))
})
export type PeersView = typeof PeersViewSchema.Type

/** What the console asks: the card at an address, read with a secret or with none. */
export const ReadCardRequestSchema = Schema.Struct({ card: Schema.String, secret: Schema.optional(Schema.String) })
/** The same, as a worker of the tenant is asked for it. */
export const ReadCardSchema = Schema.Struct({ tenant: TenantIdSchema, ...ReadCardRequestSchema.fields })
export type ReadCard = typeof ReadCardSchema.Type
export const CardFailureSchema = Schema.Literals([
  // The other side's part.
  "refused", // it answered with a status that is no success
  "timeout",
  "unreachable",
  "too_large",
  "not_a_card",
  "not_spoken", // no interface of A2A 1.0 over JSON-RPC
  "another_host", // the card leads to another host than its own
  // Ours.
  "blocked_address", // inside the network, and not listed for the worker
  "no_key",
  "unanswered", // no worker took it up in time
  "failed"
])
/** What the card says, in the other side's words and shortened: to be shown as text, and never followed. */
export const ReadCardResultSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    name: Schema.String,
    description: Schema.String,
    /** It asks its callers for a token. */
    wantsToken: Schema.Boolean,
    skills: list(Schema.Struct({ id: Schema.String, name: Schema.String, description: Schema.String }))
  }),
  Schema.Struct({ ok: Schema.Literal(false), reason: CardFailureSchema, status: Schema.optional(Schema.Finite) })
])
export type ReadCardResult = typeof ReadCardResultSchema.Type

// ---- Agent packs ----

/** A part of a pack. A job is named as in the pack in a list of packs, and as it would be installed in a plan. */
export const PackPartSchema = Schema.Struct({
  kind: Schema.Literals(["integration", "skill", "agent", "job"]),
  id: Schema.String,
  name: Schema.String
})
/** Something a tenant may choose about a pack, and which part it changes. */
export const PackSettingSchema = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: Schema.Literals(["address", "key", "model", "schedule", "hook_secret", "input"]),
  /** The integration or job it belongs to. Absent for the model, which is that of every agent of the pack. */
  of: Schema.optional(Schema.String),
  /** For an input: the field of the job's input, and what kind of value it takes. */
  field: Schema.optional(Schema.String),
  type: Schema.optional(Schema.Literals(["string", "number", "boolean"])),
  /** There is no default: each tenant gives its own. */
  required: Schema.Boolean,
  default: Schema.optional(Schema.Union([
    Scalar,
    Schema.Struct({ provider: Schema.optional(Schema.String), id: Schema.String }),
    Schema.Struct({
      cron: Schema.optional(Schema.String),
      every: Schema.optional(Schema.String),
      timezone: Schema.optional(Schema.String),
      overlap: Schema.String
    })
  ]))
})
export const PackSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** For people. What identifies the pack is `hash`, over everything in it. */
  version: Schema.String,
  description: Schema.String,
  hash: Schema.String,
  origin: PackOriginSchema,
  /** For a file: who uploaded it, and when. */
  uploadedBy: Schema.optional(Schema.String),
  uploadedAt: Schema.optional(Schema.String),
  parts: list(PackPartSchema),
  settings: list(PackSettingSchema),
  /** What it uses and does not bring: the tools of each catalog server and data source, peers, other APIs' tools. */
  requires: Schema.Struct({
    servers: Schema.Record(Schema.String, list(Schema.String)),
    databases: Schema.Record(Schema.String, list(Schema.String)),
    peers: list(Schema.String),
    tools: list(Schema.String)
  })
})
/** The pack an uploaded file held. */
export const PackUploadedSchema = Schema.Struct({ id: Schema.String, hash: Schema.String })
const PartRef = Schema.Struct({ kind: PackPartSchema.fields.kind, id: Schema.String })
/** A pack a tenant has installed, and which of its definitions are the pack's: those are changed through the pack only. */
export const PackInstallSchema = Schema.Struct({
  tenant: TenantIdSchema,
  packId: Schema.String,
  title: Schema.String,
  version: Schema.String,
  hash: Schema.String,
  origin: PackOriginSchema,
  /** What the tenant chose, by the setting's id. What it left alone is not here. */
  settings: Schema.Record(Schema.String, Schema.Unknown),
  /** Each with the version it was installed as. */
  parts: list(Schema.Struct({ ...PartRef.fields, version: Schema.String })),
  installedBy: Schema.String,
  installedAt: Schema.String
})
/** What is left for people once a pack is there. */
export const PackTodoSchema = Schema.Struct({
  kind: Schema.Literals(["bind_key", "admit_job"]),
  reason: Schema.String,
  /** For a key: the slot to bind a secret to. */
  slot: Schema.optional(Schema.String),
  /** The jobs it is for. */
  jobs: list(Schema.String)
})
/**
 * An installed pack as the console shows it, with what is still to do as things are now. `todo` is absent for whoever
 * may not read the tenant's keys and every job of the pack.
 */
export const InstalledPackSchema = Schema.Struct({
  ...PackInstallSchema.fields,
  todo: Schema.optional(list(PackTodoSchema))
})
export const PacksViewSchema = Schema.Struct({
  /** Those it may install: the ones in git, and the files it uploaded. */
  packs: list(PackSchema),
  /** Those it has, also one that is no longer in git. */
  installed: list(InstalledPackSchema),
  /** May preview, install, detach and upload one. */
  canInstall: Schema.Boolean
})
/** Why a pack cannot be installed as things are. All of them are given at once. */
export const PackBlockerSchema = Schema.Struct({
  kind: Schema.Literals([
    "installed",
    "setting",
    "id_taken",
    "limit",
    "key",
    "hook_secret",
    "a2a_client",
    "server",
    "database",
    "peer",
    "tool",
    "rule",
    "in_use"
  ]),
  reason: Schema.String,
  /** The parts it stands in the way of. None for `in_use`: something that is not of the pack needs one it takes away. */
  parts: list(PartRef),
  /** The setting to change, when it is one. */
  setting: Schema.optional(Schema.String),
  /** `tenant_admin`: in the console. `platform`: whoever deploys the platform, in git. */
  solvedBy: Schema.Literals(["tenant_admin", "platform"]),
  /** What to add under the tenant in `config/scopes.json`, when that lifts it. */
  scopes: Schema.optional(Schema.String)
})
/**
 * What installing a pack would do, before anything is done. For a tenant that has the pack, that is an upgrade, or other
 * settings for the same pack. A removal has a plan too, in which every part goes.
 */
export const PackPlanSchema = Schema.Struct({
  pack: Schema.Struct({
    id: Schema.String,
    title: Schema.String,
    version: Schema.String,
    hash: Schema.String,
    origin: PackOriginSchema
  }),
  /** What the tenant has of it now. */
  installed: Schema.optional(
    Schema.Struct({ version: Schema.String, hash: Schema.String, origin: PackOriginSchema })
  ),
  /**
   * Its parts, in order, each with the version it would have, and after them those it takes away, each with the version
   * it has. One that stays the `same` is not written: a job that uses only such parts stays admitted.
   */
  parts: list(Schema.Struct({
    ...PackPartSchema.fields,
    version: Schema.String,
    change: Schema.Literals(["add", "change", "same", "remove"])
  })),
  /** What its agents would be told: the instructions of each, and the text of each skill. `was`: what it is told now. */
  texts: list(Schema.Struct({
    kind: Schema.Literals(["agent", "skill"]),
    id: Schema.String,
    text: Schema.String,
    was: Schema.optional(Schema.String)
  })),
  blockers: list(PackBlockerSchema),
  todo: list(PackTodoSchema),
  /** What it interrupts. */
  interrupts: Schema.Struct({
    /** Jobs admitted now that no longer would be: a manager admits each again, unless it is taken away. */
    admissions: list(Schema.String),
    /** Runs under way that would stop, as after any change to what their agent is made of. */
    runs: Schema.Number
  }),
  /**
   * Identity of all of the above for this tenant, but for the number of runs: installing names it, so what is installed
   * is what was read.
   */
  hash: Schema.String
})
