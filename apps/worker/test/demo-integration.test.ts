// The demo setup against the control API, over the travel demo's own files: what one demo saved earlier is replaced
// when another wants more of the same API, and then left alone.
import { createApp, createTemporalController, demoUsers, DevAuthenticator } from "@agent-platform/control-api"
import { openStore } from "@agent-platform/control-api/testing"
import { startPostgres, startTemporal } from "@agent-platform/testing"
import { readFile } from "node:fs/promises"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { Call } from "../src/client"
import { setUpIntegration } from "../src/demo-integration"

const travel = (file: string) => new URL(`../../../agents/examples/travel/${file}`, import.meta.url)
const json = async (file: string) => JSON.parse(await readFile(travel(file), "utf8"))

/** The travel API as a demo file asks for it, with its document. */
const wantedBy = async (file: string) => {
  const demo = await json(file)
  const { documentFile, ...integration } = (demo.integrations ?? [demo.integration])[0]
  return { ...integration, document: await json(documentFile) }
}

const auth = new DevAuthenticator("test", demoUsers)
// Real Postgres and Temporal. No run is started here; a saved or removed integration reconciles the schedules, of
// which there are none.
const postgres = await startPostgres()
const temporal = await startTemporal()
const { store, pool } = await openStore(postgres.url("postgres"))
const app = createApp({
  controller: await createTemporalController(temporal.address),
  store,
  auth,
  devAuth: auth,
  ingestTokens: { acme: "acme-token" }
})

afterAll(async () => {
  await app.dispose()
  await pool.end().catch(() => {})
  await postgres.stop()
  await temporal.stop()
})

let admin: Call
const calls: string[] = []
beforeAll(async () => {
  const login = await app.request("/auth/dev-login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ userId: "carol" })
  })
  const { token } = await login.json() as { token: string }
  admin = async <T>(path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    if (method !== "GET") calls.push(method)
    const res = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`)
    return await res.json() as T
  }
})

const tools = async () => {
  const { integrations } = await admin<{ integrations: Array<{ tools: Array<{ name: string }> }> }>("/api/integrations")
  return integrations.flatMap((i) => i.tools.map((t) => t.name)).sort()
}

describe("demo setup of an integration", () => {
  it("adds it, replaces an outdated one and leaves one that serves", async () => {
    const chat = await wantedBy("demo.json")
    const paid = await wantedBy("demo-stripe.json")
    expect(await setUpIntegration(admin, chat)).toBe("added")
    expect(await setUpIntegration(admin, chat)).toBe("there")

    expect(await setUpIntegration(admin, paid)).toBe("replaced, the saved one was outdated")
    expect(await tools()).toContain("travel.confirmBooking")
    expect(calls).toEqual(["POST", "PUT"]) // in place, so that an agent that uses it goes on

    calls.length = 0
    expect(await setUpIntegration(admin, paid)).toBe("there")
    // It has all the first demo wants, so going back to that one changes nothing.
    expect(await setUpIntegration(admin, chat)).toBe("there")
    expect(calls).toEqual([])
  })

  it("replaces one that says a tool differently", async () => {
    const paid = await wantedBy("demo-stripe.json")
    const [first, ...rest] = paid.operations
    const reworded = { ...paid, operations: [{ ...first, description: "Events in a city." }, ...rest] }
    expect(await setUpIntegration(admin, reworded)).toBe("replaced, the saved one was outdated")
    expect(await setUpIntegration(admin, reworded)).toBe("there")
  })
})
