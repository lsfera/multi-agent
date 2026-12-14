import type {
  AgentSpecData,
  ApiPreview,
  Classification,
  ConfigView,
  DefinitionsView,
  IntegrationsView,
  JobGrants,
  JobView,
  NewJob,
  PluginView,
  RunDetail
} from "@agent-platform/control-api/types"
import type { Agent, Approval, Me, Run, TenantSettings, User } from "@agent-platform/control-api/types"
import type { OidcConfig } from "./oidc"

let token: string | undefined = sessionStorage.getItem("token") ?? undefined
export const currentToken = () => token
export const hasToken = () => Boolean(token)
export function setToken(t: string | undefined) {
  token = t
  if (t) sessionStorage.setItem("token", t)
  else sessionStorage.removeItem("token")
}

export class ApiError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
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
  return res.json() as Promise<T>
}

export type AuthConfig = { mode: "dev" } | ({ mode: "oidc" } & OidcConfig)

export const api = {
  authConfig: () => call<AuthConfig>("/auth/config"),
  devUsers: () => call<User[]>("/auth/dev-users"),
  devLogin: (userId: string) =>
    call<{ token: string }>("/auth/dev-login", { method: "POST", body: JSON.stringify({ userId }) }),
  me: () => call<Me>("/api/me"),
  runs: () => call<Run[]>("/api/runs"),
  run: (id: string) => call<RunDetail>(`/api/runs/${id}`),
  say: (id: string, text: string, question: number) =>
    call<{ ok: true }>(`/api/runs/${id}/messages`, { method: "POST", body: JSON.stringify({ text, question }) }),
  endChat: (id: string) => call<{ ok: true }>(`/api/runs/${id}/end`, { method: "POST" }),
  kill: (id: string) => call<{ ok: true }>(`/api/runs/${id}/kill`, { method: "POST" }),
  approvals: (status?: Approval["status"]) => call<Approval[]>(`/api/approvals${status ? `?status=${status}` : ""}`),
  decide: (id: string, approved: boolean, reason?: string) =>
    call<Approval>(`/api/approvals/${id}/decision`, { method: "POST", body: JSON.stringify({ approved, reason }) }),
  jobs: () => call<JobView[]>("/api/jobs"),
  runJob: (id: string, message?: string) =>
    call<{ runId: string }>(`/api/jobs/${id}/run`, {
      method: "POST",
      body: JSON.stringify(message === undefined ? {} : { message })
    }),
  admitJob: (id: string, grants: JobGrants & { release: string; waiveApproval?: string[] }) =>
    call<{ ok: true }>(`/api/jobs/${id}/admit`, { method: "POST", body: JSON.stringify(grants) }),
  revokeJob: (id: string) => call<{ ok: true }>(`/api/jobs/${id}/admit`, { method: "DELETE" }),
  pauseJob: (id: string, paused: boolean) =>
    call<{ ok: true; paused: boolean }>(`/api/jobs/${id}/pause`, { method: "POST", body: JSON.stringify({ paused }) }),
  plugins: () => call<PluginView[]>("/api/plugins"),
  grantPlugin: (id: string, g: { entryHash: string; tools: string[]; reason: string }) =>
    call<{ ok: true }>(`/api/plugins/${id}/grant`, { method: "POST", body: JSON.stringify(g) }),
  removePlugin: (id: string) => call<{ ok: true }>(`/api/plugins/${id}/grant`, { method: "DELETE" }),
  tryPlugin: (id: string, tool: string, args: Record<string, string | number | boolean>) =>
    call<{ result: unknown }>(`/api/plugins/${id}/try`, { method: "POST", body: JSON.stringify({ tool, args }) }),
  integrations: () => call<IntegrationsView>("/api/integrations"),
  previewIntegration: (document: unknown) =>
    call<ApiPreview>("/api/integrations/preview", { method: "POST", body: JSON.stringify({ document }) }),
  createIntegration: (i: {
    id: string
    baseUrl: string
    document: unknown
    operations: Array<{ id: string; description: string; classification: Classification; amountParam?: string }>
    subscription?: { header: string; secret: string }
  }) => call<{ ok: true }>("/api/integrations", { method: "POST", body: JSON.stringify(i) }),
  deleteIntegration: (id: string) => call<{ ok: true }>(`/api/integrations/${id}`, { method: "DELETE" }),
  definitions: () => call<DefinitionsView>("/api/definitions"),
  createAgent: (spec: AgentSpecData) =>
    call<{ ok: true }>("/api/definitions/agents", { method: "POST", body: JSON.stringify(spec) }),
  deleteAgent: (id: string) => call<{ ok: true }>(`/api/definitions/agents/${id}`, { method: "DELETE" }),
  createJob: (job: NewJob) =>
    call<{ ok: true }>("/api/definitions/jobs", { method: "POST", body: JSON.stringify(job) }),
  deleteJob: (id: string) => call<{ ok: true }>(`/api/definitions/jobs/${id}`, { method: "DELETE" }),
  config: () => call<ConfigView>("/api/config"),
  bind: (b: { level: string; scopeId: string; slot: string; secret: string; allowOverride: boolean }) =>
    call<{ ok: true }>("/api/config/bindings", { method: "PUT", body: JSON.stringify(b) }),
  unbind: (b: { level: string; scopeId: string; slot: string }) =>
    call<{ ok: true }>("/api/config/bindings", { method: "DELETE", body: JSON.stringify(b) }),
  agents: () => call<Agent[]>("/api/agents"),
  settings: () => call<TenantSettings>("/api/settings"),
  putSettings: (s: Pick<TenantSettings, "separationOfDuties">) =>
    call<TenantSettings>("/api/settings", { method: "PUT", body: JSON.stringify(s) })
}
