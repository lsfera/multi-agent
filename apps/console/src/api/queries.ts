import {
  AgentsSchema,
  AgentTestsViewSchema,
  ApprovalSchema,
  AuthConfigSchema,
  ConfigViewSchema,
  DashboardNowSchema,
  type DashboardPeriod,
  DashboardPeriodSchema,
  DashboardSchema,
  DefinitionsViewSchema,
  DevUsersSchema,
  InstallationNowSchema,
  InstallationSchema,
  IntegrationsViewSchema,
  JobsSchema,
  MeSchema,
  PacksViewSchema,
  PeersViewSchema,
  PluginsSchema,
  RunDetailSchema,
  RunsSchema,
  SettingsViewSchema
} from "@agent-platform/contracts"
import { Effect, Layer, Schema } from "effect"
import { Query } from "effect/ui"
import { isActive } from "../run/model"
import { Api, ApiFailure } from "./Api"

/**
 * What the console reads, one query per answer. The cache shares an answer between the components that show it.
 * Each query follows the topics the server announces (see `live.ts`): a change there reads it again at once. They
 * are also read every 30 seconds, a safety net for a missed announcement, and again when a page that shows them opens.
 * While the platform does not answer, a read goes on asking (`Api.read`), so a page keeps what it shows; only what the
 * sign-in page needs fails, as nothing is there to keep.
 */

/** The server's change topics; an event carries only one of these, never data. */
export const TOPICS = [
  "runs",
  "approvals",
  "agents",
  "settings",
  "jobs",
  "config",
  "plugins",
  "integrations",
  "packs"
] as const
export type Topic = (typeof TOPICS)[number]

const seg = encodeURIComponent
const SAFETY_NET = "30 seconds"
const get = <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
  Effect.map(Effect.service(Api), (api) => api.read(path, schema))
/** For the sign-in page. */
const getOnce = <S extends Schema.Decoder<unknown>>(path: string, schema: S) =>
  Effect.map(Effect.service(Api), (api) => api.call("GET", path, schema))

export const ApprovalsSchema = Schema.Array(ApprovalSchema)

export class GetAuthConfig extends Query.Service<GetAuthConfig>()("console/GetAuthConfig", {
  success: AuthConfigSchema,
  error: ApiFailure,
  staleTime: "Infinity",
  refetchInterval: (result) => result._tag === "Failure" ? "3 seconds" : undefined
}) {
  static readonly layer = this.toLayer(Effect.map(getOnce("/auth/config", AuthConfigSchema), (f) => () => f))
}

export class GetDevUsers extends Query.Service<GetDevUsers>()("console/GetDevUsers", {
  success: DevUsersSchema,
  error: ApiFailure,
  staleTime: "Infinity"
}) {
  static readonly layer = this.toLayer(Effect.map(getOnce("/auth/dev-users", DevUsersSchema), (f) => () => f))
}

export class GetRuns extends Query.Service<GetRuns>()("console/GetRuns", {
  /** How many of the newest runs; the API's own number when none is said. */
  args: { limit: Schema.optional(Schema.Number), open: Schema.optional(Schema.Boolean) },
  success: RunsSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["runs"]
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => ({ limit, open }: { readonly limit?: number | undefined; readonly open?: boolean | undefined }) =>
        api.read(
          open === true ? "/api/runs?open=yes" : limit === undefined ? "/api/runs" : `/api/runs?limit=${limit}`,
          RunsSchema
        )
    )
  )
}

export class GetRun extends Query.Service<GetRun>()("console/GetRun", {
  args: { id: Schema.String },
  success: RunDetailSchema,
  error: ApiFailure,
  staleTime: 0,
  // A run under way is read every two seconds, so a clock that is running is seen to run.
  refetchInterval: (result) => result._tag === "Success" && !isActive(result.value.run) ? SAFETY_NET : "2 seconds",
  reactivityKeys: () => ["runs", "approvals"]
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => ({ id }: { readonly id: string }) => api.read(`/api/runs/${seg(id)}`, RunDetailSchema)
    )
  )
}

export class GetApprovals extends Query.Service<GetApprovals>()("console/GetApprovals", {
  args: { status: Schema.optional(Schema.Literal("pending")) },
  success: ApprovalsSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["approvals"]
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => ({ status }: { readonly status?: "pending" | undefined }) =>
        api.read(`/api/approvals${status ? `?status=${seg(status)}` : ""}`, ApprovalsSchema)
    )
  )
}

export class GetDashboardNow extends Query.Service<GetDashboardNow>()("console/GetDashboardNow", {
  success: DashboardNowSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["runs", "approvals"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/dashboard/now", DashboardNowSchema), (f) => () => f))
}

/** A question about a time, whose days and months are those of whoever looks. */
const searchOf = (asked: Readonly<Record<string, string | undefined>>) => {
  const search = new URLSearchParams({ zone: Intl.DateTimeFormat().resolvedOptions().timeZone })
  for (const [name, value] of Object.entries(asked)) if (value !== undefined) search.set(name, value)
  return search
}
/** A long time costs the database more, and changes less. */
const howOften = (period: DashboardPeriod) => period === "24h" || period === "7d" ? "10 seconds" : "1 minute"

/**
 * What the runs of a time came to. It is read again by the clock and not at each change: the API keeps an answer for
 * some seconds, and a run's tokens come half a minute after its end, which nothing announces.
 */
export class GetDashboard extends Query.Service<GetDashboard>()("console/GetDashboard", {
  args: {
    period: DashboardPeriodSchema,
    job: Schema.optional(Schema.String),
    agent: Schema.optional(Schema.String),
    trials: Schema.optional(Schema.Literal("yes"))
  },
  success: DashboardSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: (_, { period }) => howOften(period)
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => (asked) => api.read(`/api/dashboard?${searchOf(asked)}`, DashboardSchema)
    )
  )
}

/** What the whole installation has going. The changes announced are a tenant's own, so it is read by the clock. */
export class GetInstallationNow extends Query.Service<GetInstallationNow>()("console/GetInstallationNow", {
  success: InstallationNowSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: "10 seconds"
}) {
  static readonly layer = this.toLayer(
    Effect.map(get("/api/installation/now", InstallationNowSchema), (f) => () => f)
  )
}

export class GetInstallation extends Query.Service<GetInstallation>()("console/GetInstallation", {
  args: { period: DashboardPeriodSchema, trials: Schema.optional(Schema.Literal("yes")) },
  success: InstallationSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: (_, { period }) => howOften(period)
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => (asked) => api.read(`/api/installation?${searchOf(asked)}`, InstallationSchema)
    )
  )
}

export class GetJobs extends Query.Service<GetJobs>()("console/GetJobs", {
  success: JobsSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  // Which pack a job, an agent, a skill or an API is a part of is said with it, so each follows the packs too.
  reactivityKeys: () => ["jobs", "integrations", "agents", "packs"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/jobs", JobsSchema), (f) => () => f))
}

export class GetDefinitions extends Query.Service<GetDefinitions>()("console/GetDefinitions", {
  success: DefinitionsViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["agents", "integrations", "packs"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/definitions", DefinitionsViewSchema), (f) => () => f))
}

export class GetAgentTests extends Query.Service<GetAgentTests>()("console/GetAgentTests", {
  args: { agentId: Schema.String },
  success: AgentTestsViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["agents", "runs"]
}) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.service(Api),
      (api) => ({ agentId }: { readonly agentId: string }) =>
        api.read(`/api/agents/${seg(agentId)}/tests`, AgentTestsViewSchema)
    )
  )
}

export class GetPlugins extends Query.Service<GetPlugins>()("console/GetPlugins", {
  success: PluginsSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["plugins", "agents"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/plugins", PluginsSchema), (f) => () => f))
}

export class GetIntegrations extends Query.Service<GetIntegrations>()("console/GetIntegrations", {
  success: IntegrationsViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["integrations", "packs"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/integrations", IntegrationsViewSchema), (f) => () => f))
}

/** The agents elsewhere the tenant's agents may ask. Changes are announced under `agents`, as skills are. */
export class GetPeers extends Query.Service<GetPeers>()("console/GetPeers", {
  success: PeersViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["agents"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/peers", PeersViewSchema), (f) => () => f))
}

export class GetPacks extends Query.Service<GetPacks>()("console/GetPacks", {
  success: PacksViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  // What is still to do for an installed pack: keys to bind, jobs to admit.
  reactivityKeys: () => ["packs", "config", "jobs", "agents", "integrations", "plugins"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/packs", PacksViewSchema), (f) => () => f))
}

export class GetConfig extends Query.Service<GetConfig>()("console/GetConfig", {
  success: ConfigViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["config"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/config", ConfigViewSchema), (f) => () => f))
}

export class GetAgents extends Query.Service<GetAgents>()("console/GetAgents", {
  success: AgentsSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["agents"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/agents", AgentsSchema), (f) => () => f))
}

export class GetSettings extends Query.Service<GetSettings>()("console/GetSettings", {
  success: SettingsViewSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["settings"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/settings", SettingsViewSchema), (f) => () => f))
}

/** Who is signed in, and whether their organization works here: read again, as it may be moved while they are at work. */
export class GetMe extends Query.Service<GetMe>()("console/GetMe", {
  success: MeSchema,
  error: ApiFailure,
  staleTime: 0,
  refetchInterval: SAFETY_NET,
  reactivityKeys: () => ["settings"]
}) {
  static readonly layer = this.toLayer(Effect.map(get("/api/me", MeSchema), (f) => () => f))
}

/** Whether what is shown may be old, because the platform does not answer. */
export class GetAway extends Query.StreamService<GetAway>()("console/GetAway", { success: Schema.Boolean }) {
  static readonly layer = this.toLayer(Effect.map(Effect.service(Api), (api) => () => api.away))
}

export { MeSchema }

/** Every read the console makes, for the root to provide once. */
export const queriesLayer = Layer.mergeAll(
  GetAuthConfig.layer,
  GetDevUsers.layer,
  GetAway.layer,
  GetMe.layer,
  GetRuns.layer,
  GetRun.layer,
  GetApprovals.layer,
  GetDashboardNow.layer,
  GetDashboard.layer,
  GetInstallationNow.layer,
  GetInstallation.layer,
  GetJobs.layer,
  GetDefinitions.layer,
  GetAgentTests.layer,
  GetPlugins.layer,
  GetIntegrations.layer,
  GetPacks.layer,
  GetPeers.layer,
  GetConfig.layer,
  GetAgents.layer,
  GetSettings.layer
)
