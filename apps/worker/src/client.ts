import { tenantNamespace } from "@agent-platform/arc-runtime"
import { Client, Connection } from "@temporalio/client"

// Development only (dev sign-in): what the command line tools here ask of the control API and Temporal.

export const apiUrl = process.env.CONTROL_API_URL ?? "http://localhost:8787"

/** Sends one request as a signed-in user; the control API authorizes it as for the console. */
export type Call = <T>(path: string, body?: unknown, method?: "GET" | "POST" | "PUT" | "DELETE") => Promise<T>

const send = async <T>(path: string, init: RequestInit): Promise<T> => {
  const res = await fetch(`${apiUrl}${path}`, init)
  const body = await res.json() as { error?: unknown }
  if (!res.ok) throw new Error(`${path}: ${res.status} ${String(body.error)}`)
  return body as T
}

export const signIn = async (user: string): Promise<Call> => {
  const { token } = await send<{ token: string }>("/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: user })
  })
  return (path, body, method = body === undefined ? "GET" : "POST") =>
    send(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
}

/** Starts the job, waits for its result (which the console does not show) and prints it with the run's audit entries. */
export const runJob = async (call: Call, jobId: string, seconds: number) => {
  const { runId } = await call<{ runId: string }>(`/api/jobs/${jobId}/run`, undefined, "POST")
  console.log(`run ${runId}`)
  const { tenant } = await call<{ tenant: string }>("/api/me")
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" })
  try {
    const namespace = tenantNamespace(process.env.TEMPORAL_NAMESPACE ?? "default", tenant)
    const handle = new Client({ connection, namespace }).workflow.getHandle(runId)
    const late = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error(`no answer after ${seconds} seconds: is the worker running?`)), seconds * 1000)
        .unref()
    )
    const result = await Promise.race([handle.result(), late]) as { status: string; output?: Record<string, unknown> }
    console.log(`${result.status}: ${JSON.stringify(result.output ?? {}, null, 2)}`)
    const { audit } = await call<{ audit: Array<{ step: string; outcome: string }> }>(`/api/runs/${runId}`)
    for (const a of audit) console.log(`  ${a.step}: ${a.outcome}`)
    return result
  } finally {
    await connection.close()
  }
}
