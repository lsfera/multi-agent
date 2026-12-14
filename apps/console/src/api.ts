import type { Expectations } from "@agent-platform/contracts"
import {
  AgentsSchema,
  AgentTestsViewSchema,
  ApiPreviewSchema,
  ApprovalSchema,
  AuthConfigSchema,
  ConfigViewSchema,
  DefinitionsViewSchema,
  DevLoginSchema,
  DevUsersSchema,
  IntegrationsViewSchema,
  JobsSchema,
  KeptTestSchema,
  MeSchema,
  OkSchema,
  PausedSchema,
  PluginsSchema,
  RunDetailSchema,
  RunSchema,
  StartedRunSchema,
  StartedRunsSchema,
  TenantSettingsSchema,
  TriedToolSchema
} from "@agent-platform/contracts"
import type {
  AgentSpecData,
  Approval,
  Classification,
  JobGrants,
  NewJob,
  TenantSettings
} from "@agent-platform/control-api/types"
import { Schema } from "effect"

let token: string | undefined = sessionStorage.getItem("token") ?? undefined
export const currentToken = () => token
export const hasToken = () => Boolean(token)
export function setToken(t: string | undefined) {
  token = t
  if (t) sessionStorage.setItem("token", t)
  else sessionStorage.removeItem("token")
}

export class ApiError extends Error {
  constructor(public status: number, message: string, options?: { cause?: unknown }) {
    super(message, options)
  }
}

export const RunsSchema = Schema.mutable(Schema.Array(RunSchema))
export const ApprovalsSchema = Schema.mutable(Schema.Array(ApprovalSchema))

/** Reads an answer against its schema; one that does not fit is an error like any other, never half-used data. */
export function decodeAnswer<S extends Schema.Decoder<unknown>>(schema: S, body: unknown): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(body)
  } catch (cause) {
    // The person sees the short message; what did not fit is kept for whoever opens the console.
    console.error("The server's answer did not fit its schema", cause)
    throw new ApiError(502, "The server's answer was not in the expected shape", { cause })
  }
}

/** A path segment that comes from data: an id may hold characters that mean something in a URL. */
const seg = encodeURIComponent

/** Every answer is decoded against its schema: there is no way to take one unchecked. */
async function call<S extends Schema.Decoder<unknown>>(path: string, init: RequestInit, schema: S): Promise<S["Type"]> {
  const res = await fetch(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...init.headers
    }
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    throw new ApiError(res.status, body.error ?? res.statusText)
  }
  const body: unknown = await res.json()
  return decodeAnswer(schema, body)
}

export type AuthConfig = typeof AuthConfigSchema.Type

export const api = {
  authConfig: () => call("/auth/config", {}, AuthConfigSchema),
  devUsers: () => call("/auth/dev-users", {}, DevUsersSchema),
  devLogin: (userId: string) =>
    call("/auth/dev-login", { method: "POST", body: JSON.stringify({ userId }) }, DevLoginSchema),
  me: () => call("/api/me", {}, MeSchema),
  runs: () => call("/api/runs", {}, RunsSchema),
  run: (id: string) => call(`/api/runs/${seg(id)}`, {}, RunDetailSchema),
  say: (id: string, text: string, question: number) =>
    call(`/api/runs/${seg(id)}/messages`, { method: "POST", body: JSON.stringify({ text, question }) }, OkSchema),
  endChat: (id: string) => call(`/api/runs/${seg(id)}/end`, { method: "POST" }, OkSchema),
  kill: (id: string) => call(`/api/runs/${seg(id)}/kill`, { method: "POST" }, OkSchema),
  keepTest: (runId: string, test: { id: string; name: string; expect: Expectations }) =>
    call(`/api/runs/${seg(runId)}/tests`, { method: "POST", body: JSON.stringify(test) }, KeptTestSchema),
  agentTests: (agentId: string) => call(`/api/agents/${seg(agentId)}/tests`, {}, AgentTestsViewSchema),
  runTests: (agentId: string, body: { tests?: string[]; times?: number }) =>
    call(`/api/agents/${seg(agentId)}/tests/run`, { method: "POST", body: JSON.stringify(body) }, StartedRunsSchema),
  deleteTest: (agentId: string, testId: string) =>
    call(`/api/agents/${seg(agentId)}/tests/${seg(testId)}`, { method: "DELETE" }, OkSchema),
  approvals: (status?: Approval["status"]) =>
    call(`/api/approvals${status ? `?status=${encodeURIComponent(status)}` : ""}`, {}, ApprovalsSchema),
  decide: (id: string, approved: boolean, reason?: string) =>
    call(
      `/api/approvals/${seg(id)}/decision`,
      { method: "POST", body: JSON.stringify({ approved, reason }) },
      ApprovalSchema
    ),
  jobs: () => call("/api/jobs", {}, JobsSchema),
  runJob: (id: string, message?: string) =>
    call(
      `/api/jobs/${seg(id)}/run`,
      { method: "POST", body: JSON.stringify(message === undefined ? {} : { message }) },
      StartedRunSchema
    ),
  admitJob: (id: string, grants: JobGrants & { release: string; waiveApproval?: string[] }) =>
    call(`/api/jobs/${seg(id)}/admit`, { method: "POST", body: JSON.stringify(grants) }, OkSchema),
  revokeJob: (id: string) => call(`/api/jobs/${seg(id)}/admit`, { method: "DELETE" }, OkSchema),
  testRelease: (id: string) => call(`/api/jobs/${seg(id)}/test`, { method: "POST" }, StartedRunSchema),
  pauseJob: (id: string, paused: boolean) =>
    call(`/api/jobs/${seg(id)}/pause`, { method: "POST", body: JSON.stringify({ paused }) }, PausedSchema),
  plugins: () => call("/api/plugins", {}, PluginsSchema),
  grantPlugin: (id: string, g: { entryHash: string; tools: string[]; reason: string }) =>
    call(`/api/plugins/${seg(id)}/grant`, { method: "POST", body: JSON.stringify(g) }, OkSchema),
  removePlugin: (id: string) => call(`/api/plugins/${seg(id)}/grant`, { method: "DELETE" }, OkSchema),
  tryPlugin: (id: string, tool: string, args: Record<string, string | number | boolean>) =>
    call(`/api/plugins/${seg(id)}/try`, { method: "POST", body: JSON.stringify({ tool, args }) }, TriedToolSchema),
  integrations: () => call("/api/integrations", {}, IntegrationsViewSchema),
  previewIntegration: (document: unknown) =>
    call("/api/integrations/preview", { method: "POST", body: JSON.stringify({ document }) }, ApiPreviewSchema),
  createIntegration: (i: {
    id: string
    baseUrl: string
    document: unknown
    operations: Array<{ id: string; description: string; classification: Classification; amountParam?: string }>
    subscription?: { header: string; secret: string }
  }) => call("/api/integrations", { method: "POST", body: JSON.stringify(i) }, OkSchema),
  deleteIntegration: (id: string) => call(`/api/integrations/${seg(id)}`, { method: "DELETE" }, OkSchema),
  definitions: () => call("/api/definitions", {}, DefinitionsViewSchema),
  createAgent: (spec: AgentSpecData) =>
    call("/api/definitions/agents", { method: "POST", body: JSON.stringify(spec) }, OkSchema),
  updateAgent: (spec: AgentSpecData) =>
    call(`/api/definitions/agents/${seg(spec.id)}`, { method: "PUT", body: JSON.stringify(spec) }, OkSchema),
  tryAgent: (id: string, input: Record<string, string>) =>
    call(`/api/agents/${seg(id)}/try`, { method: "POST", body: JSON.stringify({ input }) }, StartedRunSchema),
  deleteAgent: (id: string) => call(`/api/definitions/agents/${seg(id)}`, { method: "DELETE" }, OkSchema),
  createJob: (job: NewJob) => call("/api/definitions/jobs", { method: "POST", body: JSON.stringify(job) }, OkSchema),
  updateJob: (job: NewJob) =>
    call(`/api/definitions/jobs/${seg(job.id)}`, { method: "PUT", body: JSON.stringify(job) }, OkSchema),
  deleteJob: (id: string) => call(`/api/definitions/jobs/${seg(id)}`, { method: "DELETE" }, OkSchema),
  config: () => call("/api/config", {}, ConfigViewSchema),
  bind: (b: { level: string; scopeId: string; slot: string; secret: string; allowOverride: boolean }) =>
    call("/api/config/bindings", { method: "PUT", body: JSON.stringify(b) }, OkSchema),
  unbind: (b: { level: string; scopeId: string; slot: string }) =>
    call("/api/config/bindings", { method: "DELETE", body: JSON.stringify(b) }, OkSchema),
  agents: () => call("/api/agents", {}, AgentsSchema),
  settings: () => call("/api/settings", {}, TenantSettingsSchema),
  putSettings: (s: Partial<Pick<TenantSettings, "separationOfDuties" | "amountCapped" | "amountCap">>) =>
    call("/api/settings", { method: "PUT", body: JSON.stringify(s) }, TenantSettingsSchema)
}
