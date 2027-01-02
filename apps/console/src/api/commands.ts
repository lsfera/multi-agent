import type { NewJob } from "@agent-platform/contracts"
import {
  AgentSpecDataSchema,
  ApiPreviewSchema,
  ApprovalSchema,
  ExpectationsSchema,
  JobGrantsSchema,
  KeptTestSchema,
  OkSchema,
  PackPlanSchema,
  PackUploadedSchema,
  PausedSchema,
  PeerDraftSchema,
  ReadCardResultSchema,
  StartedRunSchema,
  StartedRunsSchema,
  TenantSettingsSchema,
  TriedOperationSchema,
  TriedToolSchema
} from "@agent-platform/contracts"
import { Effect, Layer, Schema } from "effect"
import { Reactivity } from "effect/reactivity"
import { Command } from "effect/ui"
import { HtmlFiles } from "effect/ui/html"
import { Api, ApiFailure } from "./Api"
import type { Topic } from "./queries"

/**
 * Every change the console asks of the control API, one Command each. They are shared by the pages that offer them,
 * so each returns the API's answer and fails with an `ApiFailure`; the page that issues one maps both with
 * `Command.match`. A change that took effect makes the queries of its topics stale at once; the server's live
 * updates say the same a moment later, for every other tab. So does one that got no answer, as it may have been made.
 */

const seg = encodeURIComponent

/** Builds a body that captures the API once, and marks the topics it changes when it succeeds. */
const writes = <Args, A>(
  topics: ReadonlyArray<Topic>,
  body: (api: Api["Service"], args: Args) => Effect.Effect<A, ApiFailure>
) =>
  Effect.gen(function*() {
    const api = yield* Api
    const reactivity = yield* Reactivity.Reactivity
    return (args: Args) =>
      reactivity.mutation(topics, body(api, args)).pipe(
        Effect.tapError((e) => e.away === true ? reactivity.invalidate(topics) : Effect.void)
      )
  })

const Scalar = Schema.Union([Schema.String, Schema.Number, Schema.Boolean])

// ---- Runs ----

export class KillRun extends Command.Service<KillRun>()("console/KillRun", {
  args: { runId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["runs"],
      (api, { runId }: { readonly runId: string }) => api.call("POST", `/api/runs/${seg(runId)}/kill`, OkSchema)
    )
  )
}

export class SayInChat extends Command.Service<SayInChat>()("console/SayInChat", {
  args: { runId: Schema.String, text: Schema.String, question: Schema.Number },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["runs"],
      (api, { question, runId, text }: { readonly runId: string; readonly text: string; readonly question: number }) =>
        api.call("POST", `/api/runs/${seg(runId)}/messages`, OkSchema, { text, question })
    )
  )
}

export class EndChat extends Command.Service<EndChat>()("console/EndChat", {
  args: { runId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["runs"],
      (api, { runId }: { readonly runId: string }) => api.call("POST", `/api/runs/${seg(runId)}/end`, OkSchema)
    )
  )
}

// ---- Tests kept from runs ----

export class KeepTest extends Command.Service<KeepTest>()("console/KeepTest", {
  args: { runId: Schema.String, id: Schema.String, name: Schema.String, expect: ExpectationsSchema },
  success: KeptTestSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents"],
      (api, { runId, ...test }: {
        readonly runId: string
        readonly id: string
        readonly name: string
        readonly expect: typeof ExpectationsSchema.Type
      }) => api.call("POST", `/api/runs/${seg(runId)}/tests`, KeptTestSchema, test)
    )
  )
}

export class RunTests extends Command.Service<RunTests>()("console/RunTests", {
  args: { agentId: Schema.String, tests: Schema.optional(Schema.Array(Schema.String)), times: Schema.Number },
  success: StartedRunsSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "runs"],
      (api, { agentId, ...body }: {
        readonly agentId: string
        readonly tests?: ReadonlyArray<string> | undefined
        readonly times: number
      }) => api.call("POST", `/api/agents/${seg(agentId)}/tests/run`, StartedRunsSchema, body)
    )
  )
}

export class DeleteTest extends Command.Service<DeleteTest>()("console/DeleteTest", {
  args: { agentId: Schema.String, testId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents"],
      (api, { agentId, testId }: { readonly agentId: string; readonly testId: string }) =>
        api.call("DELETE", `/api/agents/${seg(agentId)}/tests/${seg(testId)}`, OkSchema)
    )
  )
}

// ---- Approvals ----

export class Decide extends Command.Service<Decide>()("console/Decide", {
  args: { approvalId: Schema.String, approved: Schema.Boolean, reason: Schema.optional(Schema.String) },
  success: ApprovalSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["approvals", "runs"],
      (api, { approvalId, ...body }: {
        readonly approvalId: string
        readonly approved: boolean
        readonly reason?: string | undefined
      }) => api.call("POST", `/api/approvals/${seg(approvalId)}/decision`, ApprovalSchema, body)
    )
  )
}

// ---- Jobs ----

export class RunJob extends Command.Service<RunJob>()("console/RunJob", {
  args: { jobId: Schema.String, message: Schema.optional(Schema.String) },
  success: StartedRunSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["runs"],
      (api, { jobId, message }: { readonly jobId: string; readonly message?: string | undefined }) =>
        api.call("POST", `/api/jobs/${seg(jobId)}/run`, StartedRunSchema, message === undefined ? {} : { message })
    )
  )
}

export class AdmitJob extends Command.Service<AdmitJob>()("console/AdmitJob", {
  args: {
    jobId: Schema.String,
    release: Schema.String,
    grants: JobGrantsSchema,
    waiveApproval: Schema.Array(Schema.String)
  },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs"],
      (api, { grants, jobId, release, waiveApproval }: {
        readonly jobId: string
        readonly release: string
        readonly grants: typeof JobGrantsSchema.Type
        readonly waiveApproval: ReadonlyArray<string>
      }) => api.call("POST", `/api/jobs/${seg(jobId)}/admit`, OkSchema, { ...grants, release, waiveApproval })
    )
  )
}

export class RevokeJob extends Command.Service<RevokeJob>()("console/RevokeJob", {
  args: { jobId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs"],
      (api, { jobId }: { readonly jobId: string }) => api.call("DELETE", `/api/jobs/${seg(jobId)}/admit`, OkSchema)
    )
  )
}

export class TestRelease extends Command.Service<TestRelease>()("console/TestRelease", {
  args: { jobId: Schema.String },
  success: StartedRunSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs", "runs"],
      (api, { jobId }: { readonly jobId: string }) => api.call("POST", `/api/jobs/${seg(jobId)}/test`, StartedRunSchema)
    )
  )
}

export class PauseJob extends Command.Service<PauseJob>()("console/PauseJob", {
  args: { jobId: Schema.String, paused: Schema.Boolean },
  success: PausedSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs"],
      (api, { jobId, paused }: { readonly jobId: string; readonly paused: boolean }) =>
        api.call("POST", `/api/jobs/${seg(jobId)}/pause`, PausedSchema, { paused })
    )
  )
}

// ---- Catalog servers ----

export class GrantPlugin extends Command.Service<GrantPlugin>()("console/GrantPlugin", {
  args: {
    pluginId: Schema.String,
    entryHash: Schema.String,
    tools: Schema.Array(Schema.String),
    reason: Schema.String
  },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["plugins"],
      (api, { pluginId, ...grant }: {
        readonly pluginId: string
        readonly entryHash: string
        readonly tools: ReadonlyArray<string>
        readonly reason: string
      }) => api.call("POST", `/api/plugins/${seg(pluginId)}/grant`, OkSchema, grant)
    )
  )
}

export class RemovePlugin extends Command.Service<RemovePlugin>()("console/RemovePlugin", {
  args: { pluginId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["plugins"],
      (api, { pluginId }: { readonly pluginId: string }) =>
        api.call("DELETE", `/api/plugins/${seg(pluginId)}/grant`, OkSchema)
    )
  )
}

export class TryPluginTool extends Command.Service<TryPluginTool>()("console/TryPluginTool", {
  args: { pluginId: Schema.String, tool: Schema.String, args: Schema.Record(Schema.String, Scalar) },
  success: TriedToolSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { args, pluginId, tool }: {
        readonly pluginId: string
        readonly tool: string
        readonly args: Readonly<Record<string, string | number | boolean>>
      }) => api.call("POST", `/api/plugins/${seg(pluginId)}/try`, TriedToolSchema, { tool, args })
    )
  )
}

/** One read of a saved API, asked by a worker with what is typed. */
export class TryIntegration extends Command.Service<TryIntegration>()("console/TryIntegration", {
  args: { id: Schema.String, tool: Schema.String, args: Schema.Record(Schema.String, Scalar) },
  success: TriedOperationSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { args, id, tool }: {
        readonly id: string
        readonly tool: string
        readonly args: Readonly<Record<string, string | number | boolean>>
      }) => api.call("POST", `/api/integrations/${seg(id)}/try`, TriedOperationSchema, { tool, args })
    )
  )
}

// ---- Agent packs ----

/** What a tenant chose, by the setting's id: checked by the control API. */
const PackSettings = Schema.Record(Schema.String, Schema.Unknown)
type PackSettings = typeof PackSettings.Type

/** Says what installing a pack would do, upgrading it or changing its settings. It changes nothing. */
export class PlanPack extends Command.Service<PlanPack>()("console/PlanPack", {
  /** `over`: when the pack was last changed as the form saw it, null when it was not there. The API refuses if that is no longer so. */
  args: { packId: Schema.String, settings: PackSettings, over: Schema.NullOr(Schema.String) },
  success: PackPlanSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { over, packId, settings }: {
        readonly packId: string
        readonly settings: PackSettings
        readonly over: string | null
      }) => api.call("POST", `/api/packs/${seg(packId)}/plan`, PackPlanSchema, { settings, over })
    )
  )
}

/** `plan`: the hash of the preview that was read, so what is installed is what was read. */
export class InstallPack extends Command.Service<InstallPack>()("console/InstallPack", {
  args: { packId: Schema.String, settings: PackSettings, plan: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["packs"],
      (api, { packId, ...body }: {
        readonly packId: string
        readonly settings: PackSettings
        readonly plan: string
      }) => api.call("POST", `/api/packs/${seg(packId)}/install`, OkSchema, body)
    )
  )
}

/** Says what removing a pack would do. It changes nothing. */
export class PlanPackRemoval extends Command.Service<PlanPackRemoval>()("console/PlanPackRemoval", {
  args: { packId: Schema.String },
  success: PackPlanSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { packId }: { readonly packId: string }) =>
        api.call("POST", `/api/packs/${seg(packId)}/remove/plan`, PackPlanSchema)
    )
  )
}

export class RemovePack extends Command.Service<RemovePack>()("console/RemovePack", {
  args: { packId: Schema.String, plan: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["packs"],
      (api, { packId, plan }: { readonly packId: string; readonly plan: string }) =>
        api.call("POST", `/api/packs/${seg(packId)}/remove`, OkSchema, { plan })
    )
  )
}

export class DetachPack extends Command.Service<DetachPack>()("console/DetachPack", {
  args: { packId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["packs"],
      (api, { packId }: { readonly packId: string }) => api.call("POST", `/api/packs/${seg(packId)}/detach`, OkSchema)
    )
  )
}

export class UploadPack extends Command.Service<UploadPack>()("console/UploadPack", {
  args: { file: Schema.instanceOf(File) },
  success: PackUploadedSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(["packs"], (api, { file }: { readonly file: File }) =>
      HtmlFiles.readAsBytes(file).pipe(
        Effect.mapError(() => new ApiFailure({ status: 0, message: `${file.name} could not be read` })),
        Effect.flatMap((bytes) => api.call("POST", "/api/packs", PackUploadedSchema, bytes))
      ))
  )
}

export class RemovePackFile extends Command.Service<RemovePackFile>()("console/RemovePackFile", {
  args: { packId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["packs"],
      (api, { packId }: { readonly packId: string }) => api.call("DELETE", `/api/packs/${seg(packId)}/file`, OkSchema)
    )
  )
}

// ---- API integrations ----

/** An OpenAPI document as the person pasted it: the server reads and checks it. */
const Document = Schema.Unknown

export class PreviewIntegration extends Command.Service<PreviewIntegration>()("console/PreviewIntegration", {
  args: { document: Document },
  success: ApiPreviewSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { document }: { readonly document: unknown }) =>
        api.call("POST", "/api/integrations/preview", ApiPreviewSchema, { document })
    )
  )
}

const OperationChoice = Schema.Struct({
  id: Schema.String,
  description: Schema.String,
  classification: Schema.Literals(["public", "internal", "confidential", "restricted"]),
  amountParam: Schema.optional(Schema.String),
  arguments: Schema.optional(Schema.Array(Schema.Struct({
    field: Schema.String,
    name: Schema.String,
    description: Schema.optional(Schema.String),
    required: Schema.optional(Schema.Boolean),
    scale: Schema.optional(Schema.Literals([10, 100, 1000]))
  }))),
  fixed: Schema.optional(Schema.Array(Schema.Struct({ field: Schema.String, value: Scalar }))),
  keep: Schema.optional(Schema.Array(Schema.String))
})
export type OperationChoice = typeof OperationChoice.Type

const IntegrationBody = Schema.Struct({
  id: Schema.String,
  baseUrl: Schema.String,
  /** Absent: one saved before keeps its operations as they were read. */
  document: Schema.optional(Document),
  operations: Schema.Array(OperationChoice),
  subscription: Schema.optional(Schema.Struct({
    header: Schema.String,
    secret: Schema.String,
    scheme: Schema.optional(Schema.Literals(["bearer", "basic"]))
  }))
})

export class SaveIntegration extends Command.Service<SaveIntegration>()("console/SaveIntegration", {
  args: { integration: IntegrationBody, existing: Schema.Boolean },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["integrations"],
      (
        api,
        { existing, integration }: { readonly integration: typeof IntegrationBody.Type; readonly existing: boolean }
      ) =>
        existing
          ? api.call("PUT", `/api/integrations/${seg(integration.id)}`, OkSchema, integration)
          : api.call("POST", "/api/integrations", OkSchema, integration)
    )
  )
}

export class DeleteIntegration extends Command.Service<DeleteIntegration>()("console/DeleteIntegration", {
  args: { id: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["integrations"],
      (api, { id }: { readonly id: string }) => api.call("DELETE", `/api/integrations/${seg(id)}`, OkSchema)
    )
  )
}

// ---- Remote agents ----

/**
 * The card at an address, read by a worker of the tenant with a secret or with none. It changes nothing; asking again
 * stops waiting for the answer before.
 */
export class ReadCard extends Command.Service<ReadCard>()("console/ReadCard", {
  args: { card: Schema.String, secret: Schema.optional(Schema.String) },
  success: ReadCardResultSchema,
  error: ApiFailure,
  mode: "switch"
}) {
  static readonly layer = this.toLayer(
    writes(
      [],
      (api, { card, secret }: { readonly card: string; readonly secret?: string | undefined }) =>
        api.call("POST", "/api/peers/card", ReadCardResultSchema, {
          card,
          ...(secret === undefined ? {} : { secret })
        })
    )
  )
}

export class SavePeer extends Command.Service<SavePeer>()("console/SavePeer", {
  args: { peer: PeerDraftSchema, existing: Schema.Boolean },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (api, { existing, peer }: { readonly peer: typeof PeerDraftSchema.Type; readonly existing: boolean }) =>
        existing
          ? api.call("PUT", `/api/peers/${seg(peer.id)}`, OkSchema, peer)
          : api.call("POST", "/api/peers", OkSchema, peer)
    )
  )
}

export class DeletePeer extends Command.Service<DeletePeer>()("console/DeletePeer", {
  args: { peerId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (api, { peerId }: { readonly peerId: string }) => api.call("DELETE", `/api/peers/${seg(peerId)}`, OkSchema)
    )
  )
}

// ---- Agents and jobs made in the console ----

export class SaveAgent extends Command.Service<SaveAgent>()("console/SaveAgent", {
  args: { spec: AgentSpecDataSchema, existing: Schema.Boolean },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents"],
      (api, { existing, spec }: { readonly spec: typeof AgentSpecDataSchema.Type; readonly existing: boolean }) =>
        existing
          ? api.call("PUT", `/api/definitions/agents/${seg(spec.id)}`, OkSchema, spec)
          : api.call("POST", "/api/definitions/agents", OkSchema, spec)
    )
  )
}

export class TryAgent extends Command.Service<TryAgent>()("console/TryAgent", {
  args: { agentId: Schema.String, input: Schema.Record(Schema.String, Schema.String) },
  success: StartedRunSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["runs"],
      (api, { agentId, input }: { readonly agentId: string; readonly input: Readonly<Record<string, string>> }) =>
        api.call("POST", `/api/agents/${seg(agentId)}/try`, StartedRunSchema, { input })
    )
  )
}

export class DeleteAgent extends Command.Service<DeleteAgent>()("console/DeleteAgent", {
  args: { agentId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (api, { agentId }: { readonly agentId: string }) =>
        api.call("DELETE", `/api/definitions/agents/${seg(agentId)}`, OkSchema)
    )
  )
}

/** Takes an agent of git off the list of those workers registered; one saved in the console is not touched. */
export class ForgetAgent extends Command.Service<ForgetAgent>()("console/ForgetAgent", {
  args: { agentId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (api, { agentId }: { readonly agentId: string }) => api.call("DELETE", `/api/agents/${seg(agentId)}`, OkSchema)
    )
  )
}

export class SaveSkill extends Command.Service<SaveSkill>()("console/SaveSkill", {
  args: {
    skill: Schema.Struct({ id: Schema.String, description: Schema.String, text: Schema.String }),
    existing: Schema.Boolean
  },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (
        api,
        { existing, skill }: {
          readonly skill: { readonly id: string; readonly description: string; readonly text: string }
          readonly existing: boolean
        }
      ) =>
        existing
          ? api.call("PUT", `/api/definitions/skills/${seg(skill.id)}`, OkSchema, skill)
          : api.call("POST", "/api/definitions/skills", OkSchema, skill)
    )
  )
}

export class DeleteSkill extends Command.Service<DeleteSkill>()("console/DeleteSkill", {
  args: { skillId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["agents", "jobs"],
      (api, { skillId }: { readonly skillId: string }) =>
        api.call("DELETE", `/api/definitions/skills/${seg(skillId)}`, OkSchema)
    )
  )
}

/**
 * A job as the console writes it. The control API decodes and checks it (`definitions.ts`); here it is carried as
 * the server's `NewJob`, which `saveJob` takes, so the form cannot send another shape.
 */
const JobBody = Schema.Unknown

export class SaveJob extends Command.Service<SaveJob>()("console/SaveJob", {
  args: { jobId: Schema.String, job: JobBody, existing: Schema.Boolean },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs"],
      (api, { existing, job, jobId }: { readonly jobId: string; readonly job: unknown; readonly existing: boolean }) =>
        existing
          ? api.call("PUT", `/api/definitions/jobs/${seg(jobId)}`, OkSchema, job)
          : api.call("POST", "/api/definitions/jobs", OkSchema, job)
    )
  )
}
export const saveJob = (job: NewJob, existing: boolean) => SaveJob.make({ jobId: job.id, job, existing })

export class DeleteJob extends Command.Service<DeleteJob>()("console/DeleteJob", {
  args: { jobId: Schema.String },
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["jobs"],
      (api, { jobId }: { readonly jobId: string }) =>
        api.call("DELETE", `/api/definitions/jobs/${seg(jobId)}`, OkSchema)
    )
  )
}

// ---- Keys and settings ----

const BindingKey = Schema.Struct({ level: Schema.String, scopeId: Schema.String, slot: Schema.String })
const Binding = Schema.Struct({ ...BindingKey.fields, secret: Schema.String, allowOverride: Schema.Boolean })

export class Bind extends Command.Service<Bind>()("console/Bind", {
  args: Binding,
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["config"],
      (api, binding: typeof Binding.Type) => api.call("PUT", "/api/config/bindings", OkSchema, binding)
    )
  )
}

export class Unbind extends Command.Service<Unbind>()("console/Unbind", {
  args: BindingKey,
  success: OkSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["config"],
      (api, binding: typeof BindingKey.Type) => api.call("DELETE", "/api/config/bindings", OkSchema, binding)
    )
  )
}

const SettingsChange = Schema.Struct({
  separationOfDuties: Schema.Boolean,
  amountCapped: Schema.Boolean,
  amountCap: Schema.Number
})

export class SaveSettings extends Command.Service<SaveSettings>()("console/SaveSettings", {
  args: SettingsChange,
  success: TenantSettingsSchema,
  error: ApiFailure
}) {
  static readonly layer = this.toLayer(
    writes(
      ["settings"],
      (api, settings: typeof SettingsChange.Type) => api.call("PUT", "/api/settings", TenantSettingsSchema, settings)
    )
  )
}

/** Every change the console makes, for the root to provide once. */
export const commandsLayer = Layer.mergeAll(
  KillRun.layer,
  SayInChat.layer,
  EndChat.layer,
  KeepTest.layer,
  RunTests.layer,
  DeleteTest.layer,
  Decide.layer,
  RunJob.layer,
  AdmitJob.layer,
  RevokeJob.layer,
  TestRelease.layer,
  PauseJob.layer,
  GrantPlugin.layer,
  RemovePlugin.layer,
  TryPluginTool.layer,
  PlanPack.layer,
  InstallPack.layer,
  PlanPackRemoval.layer,
  RemovePack.layer,
  DetachPack.layer,
  UploadPack.layer,
  RemovePackFile.layer,
  PreviewIntegration.layer,
  TryIntegration.layer,
  SaveIntegration.layer,
  DeleteIntegration.layer,
  SaveAgent.layer,
  TryAgent.layer,
  DeleteAgent.layer,
  ForgetAgent.layer,
  SaveSkill.layer,
  DeleteSkill.layer,
  ReadCard.layer,
  SavePeer.layer,
  DeletePeer.layer,
  SaveJob.layer,
  DeleteJob.layer,
  Bind.layer,
  Unbind.layer,
  SaveSettings.layer
)
