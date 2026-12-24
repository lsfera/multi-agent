import { a2aClient } from "@agent-platform/arc-a2a"
import { staticSecrets } from "@agent-platform/arc-config"
import { Effect } from "effect"
import { createHmac } from "node:crypto"
import { describe, expect, it } from "vitest"
import { createApp, createHookApp, decodeJob, demoUsers, DevAuthenticator, type Scopes } from "../src"
import { runId } from "../src/domain/ids"
import { MAX_QUEUED } from "../src/domain/turns"
import type { JobView } from "../src/domain/types"
import { freshStore } from "./support/store"
import { freshTemporal } from "./support/temporal"

// Limits on the runs at work, as the API keeps them: what a run is told when it asks for its turn, who is told when a
// place comes free, and what is refused when too many wait. The worker is played by hand; the whole of it, with a real
// one, is apps/worker/test/limits.integration.test.ts. That the count is right is store.contract.test.ts's.

const run_ = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const SECRET = "s3cret"
const input = { note: "string" }
const job = await run_(decodeJob({
  id: "limited",
  tenant: "acme",
  name: "Limited",
  agentId: "clerk",
  input: {},
  manual: true,
  concurrentRuns: 1,
  push: { eventType: "com.example.made", secret: "made", input, ratePerMinute: 600, maxConcurrent: 50 },
  a2a: { clients: ["ordering"], input, ratePerMinute: 600, maxConcurrent: 50 }
}))
const { concurrentRuns: _, ...unlimited } = { ...job, id: "unlimited" }

const setup = async (concurrentRuns?: number) => {
  const { pool, store } = await freshStore()
  const devAuth = new DevAuthenticator("test-secret", demoUsers)
  const { controller, probe } = await freshTemporal()
  const scopes: Scopes = {
    levels: ["organization", "tenant"],
    organization: {},
    tenants: {
      acme: {
        teams: [],
        secrets: [],
        a2aClients: { ordering: "a2a-ordering" },
        ...(concurrentRuns === undefined ? {} : { concurrentRuns })
      }
    }
  }
  const jobs = [job, await run_(decodeJob(unlimited))]
  const app = createApp({
    store,
    auth: devAuth,
    devAuth,
    controller,
    jobs,
    scopes,
    ingestTokens: { acme: "acme-token", globex: "globex-token" }
  })
  const hooks = createHookApp({
    jobs,
    store: app.store,
    controller,
    secrets: staticSecrets({ made: [SECRET], "a2a-ordering": ["ordering-token"] }),
    scopes,
    run: app.run,
    a2a: { api: app.runApi }
  })
  const call = async (who: string, method: string, path: string, body?: unknown) => {
    const response = await app.request(path, {
      method,
      headers: { authorization: `Bearer ${devAuth.issue(who, Date.now())}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    })
    return { status: response.status, body: await response.json() as any }
  }
  const internal = async (path: string, body: unknown, token = "acme-token") => {
    const response = await app.request(`/internal${path}`, {
      method: "POST",
      headers: { "x-ingest-token": token, "content-type": "application/json" },
      body: JSON.stringify(body)
    })
    return { status: response.status, body: await response.json() as any }
  }
  expect(
    (await internal("/agents", {
      tenant: "acme",
      id: "clerk",
      name: "Clerk",
      description: "Answers",
      riskTier: "standard",
      specHash: "sha256:clerk",
      tools: [],
      limits: { maxSteps: 3, approvalTimeoutMs: 1000 }
    })).status
  ).toBe(200)
  const views = async (): Promise<JobView[]> => (await call("mia", "GET", "/api/jobs")).body
  const admit = async (id: string) => {
    const { release } = (await views()).find((j) => j.id === id)!
    const admitted = await call("mia", "POST", `/api/jobs/${id}/admit`, {
      release,
      view: [],
      edit: [],
      run: ["operator"]
    })
    expect(admitted.status).toBe(200)
  }
  for (const j of jobs) await admit(j.id)

  const start = async (id = "limited") => {
    const started = await call("dave", "POST", `/api/jobs/${id}/run`, {})
    expect(started.status).toBe(200)
    return started.body.runId as string
  }
  const reportOf = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    tenant: "acme",
    agentId: "clerk",
    status: "running",
    startedAt: new Date().toISOString(),
    requester: "dave",
    summary: {},
    ...over
  })
  const ask = async (id: string, over: Record<string, unknown> = {}) => {
    const answer = await internal("/runs/turn", reportOf(id, over))
    expect(answer.status).toBe(200)
    return answer.body.granted as boolean
  }
  const end = async (id: string) =>
    expect((await internal("/runs", reportOf(id, { status: "succeeded", outcome: "succeeded" }))).status).toBe(200)
  /** Every event was taken, a run's turn among them. From the table: one that failed is not pending until its next try. */
  const allTold = async () => {
    const { rows } = await pool.query("SELECT doc->>'_tag' AS tag, delivered_at IS NOT NULL AS done FROM outbox")
    expect(rows).toContainEqual({ tag: "TurnGranted", done: true })
    expect(rows.filter((e) => !e.done)).toEqual([])
  }
  const statusOf = async (id: string) => (await run_(store.getRun(runId(id))))?.status
  const byHook = () => {
    const raw = JSON.stringify({
      specversion: "1.0",
      id: "evt-1",
      source: "https://example.com",
      type: "com.example.made",
      data: { note: "x" }
    })
    const ts = String(Math.floor(Date.now() / 1000))
    return hooks.request("/hooks/limited", {
      method: "POST",
      body: raw,
      headers: {
        "x-timestamp": ts,
        "x-signature-256": `sha256=${createHmac("sha256", SECRET).update(`${ts}.${raw}`).digest("hex")}`
      }
    })
  }
  const byAgent = async () => {
    const client = await a2aClient({
      cardUrl: "http://peer.test/a2a/limited/.well-known/agent-card.json",
      token: "ordering-token",
      fetchImpl:
        (async (i: Parameters<typeof fetch>[0], init?: RequestInit) =>
          hooks.request(new Request(i, init))) as typeof fetch
    })
    return client.send({ messageId: "m-1", data: { note: "x" }, metadata: {} })
  }
  return {
    app,
    store,
    pool,
    probe,
    call,
    internal,
    views,
    admit,
    start,
    reportOf,
    ask,
    end,
    statusOf,
    allTold,
    byHook,
    byAgent
  }
}

describe("a run asks for its turn", () => {
  it("is told to wait while its job is full, and that its turn has come when a place is free", async () => {
    const t = await setup()
    const first = await t.start()
    const second = await t.start()
    // Neither has begun, so neither takes a place before a worker has it.
    expect([await t.statusOf(first), await t.statusOf(second)]).toEqual(["queued", "queued"])
    expect(await t.ask(first)).toBe(true)
    expect(await t.ask(second)).toBe(false)
    expect([await t.statusOf(first), await t.statusOf(second)]).toEqual(["running", "queued"])
    await t.app.deliverEvents()
    expect(await t.probe.signals(runId(second), "turn")).toHaveLength(0)

    await t.end(first)
    expect(await t.statusOf(second)).toBe("running")
    await t.app.deliverEvents()
    expect(await t.probe.signals(runId(second), "turn")).toHaveLength(1)
    await t.allTold()
    expect(await t.ask(second)).toBe(true)
  })

  it("starts at once, as before, where nothing limits it", async () => {
    const t = await setup()
    const id = await t.start("unlimited")
    expect(await t.statusOf(id)).toBe("running")
    expect(await t.ask(id)).toBe(true)
  })

  it("counts every run of a tenant with a limit, a trial of an agent too", async () => {
    const t = await setup(1)
    expect(await t.ask(await t.start("unlimited"))).toBe(true)
    const trial = await t.call("carol", "POST", "/api/agents/clerk/try", { input: {} })
    expect(trial.status).toBe(200)
    expect(await t.statusOf(trial.body.runId)).toBe("queued")
    expect(await t.ask(trial.body.runId, { requester: "carol", trial: true })).toBe(false)
  })

  it("is answered for its own tenant's runs only, and those Temporal knows", async () => {
    const t = await setup()
    const id = await t.start()
    expect((await t.internal("/runs/turn", t.reportOf(id), "globex-token")).status).toBe(403)
    expect((await t.internal("/runs/turn", t.reportOf(id, { tenant: "globex" }), "globex-token")).status).toBe(403)
    expect((await t.internal("/runs/turn", t.reportOf("run-of-nobody"))).status).toBe(403)
    expect(await t.statusOf("run-of-nobody")).toBeUndefined()
    expect(await t.statusOf(id)).toBe("queued")
  })

  it("is held to the limit of the job as it was when the run started", async () => {
    const t = await setup()
    const made = {
      id: "changing",
      name: "Changing",
      agentId: "clerk",
      input: {},
      manual: true
    }
    expect(
      (await t.call("carol", "POST", "/api/definitions/agents", {
        id: "own-clerk",
        name: "Clerk",
        description: "",
        riskTier: "standard",
        instructions: "Answer.",
        tools: [],
        output: { answer: { type: "string", description: "The answer" } },
        limits: { maxSteps: 3, approvalTimeoutMs: 60_000 },
        model: { provider: "ollama", id: "m" }
      })).status
    ).toBe(200)
    const save = async (method: string, path: string, concurrentRuns?: number) => {
      const saved = await t.call("carol", method, `/api/definitions/jobs${path}`, {
        ...made,
        agentId: "own-clerk",
        ...(concurrentRuns === undefined ? {} : { concurrentRuns })
      })
      return saved.status
    }
    expect(await save("POST", "", 1)).toBe(200)
    const versionNow = async () => (await run_(t.store.listVersions("acme" as never, "job", "changing")))[0]!.hash
    const old = await versionNow()
    for (const wrong of [0, 1.5, 1001]) expect(await save("PUT", "/changing", wrong)).toBe(400)
    expect(await save("PUT", "/changing", 2)).toBe(200)
    const now = await versionNow()
    expect(now).not.toBe(old)
    expect((await t.views()).find((j) => j.id === "changing")?.concurrentRuns).toBe(2)

    // Runs of both versions, as Temporal would have them.
    const uuid = (n: number) => `run-changing-00000000-0000-4000-8000-00000000000${n}`
    for (const n of [1, 2, 3]) {
      await run_(t.store.insertRunIfAbsent({ ...t.reportOf(uuid(n)), status: "queued" } as never))
    }
    expect(await t.ask(uuid(1), { summary: { job: old } })).toBe(true)
    expect(await t.ask(uuid(2), { summary: { job: old } })).toBe(false)
    expect(await t.ask(uuid(3), { summary: { job: now } })).toBe(true)
    // Left out of the form, the job has no limit of its own again.
    expect(await save("PUT", "/changing")).toBe(200)
    expect((await t.views()).find((j) => j.id === "changing")).not.toHaveProperty("concurrentRuns")
  })
})

describe("a place that came free with nobody to say so", () => {
  it("is given by the sweep, and a run that is over by then is told nothing, for good", async () => {
    const t = await setup()
    const [first, second] = [await t.start(), await t.start()] as const
    expect([await t.ask(first), await t.ask(second)]).toEqual([true, false])
    // The first is closed as lost, by no report: its record is written directly.
    await t.pool.query("UPDATE runs SET status = 'failed', outcome = 'escalated' WHERE id = $1", [first])
    await t.app.giveTurns()
    expect(await t.statusOf(second)).toBe("running")
    await t.probe.close(runId(second))
    await t.app.deliverEvents()
    await t.allTold()
  })
})

describe("a queue that is full", () => {
  const fill = (t: Awaited<ReturnType<typeof setup>>) =>
    t.pool.query(
      `INSERT INTO runs (id, tenant, agent_id, status, started_at, requester, summary, trial)
         SELECT 'waits-' || g, 'acme', 'clerk', 'queued', now(), 'x', '{}', false FROM generate_series(1, $1) g`,
      [MAX_QUEUED]
    )

  it("takes no more, whoever starts one", async () => {
    const t = await setup()
    await fill(t)
    const person = await t.call("dave", "POST", "/api/jobs/limited/run", {})
    expect(person).toMatchObject({ status: 409, body: { error: "too many runs are waiting for their turn" } })
    const hook = await t.byHook()
    expect(hook.status).toBe(429)
    expect(hook.headers.get("retry-after")).toBe("30")
    await expect(t.byAgent()).rejects.toThrow("too many runs are waiting for their turn")
    expect(await t.probe.started()).toEqual([])
    // It is the queue of what is limited: a job that nothing limits does not wait in it.
    await t.start("unlimited")
  })

  it("lets a webhook and a caller in while there is room, as runs that wait for their turn", async () => {
    const t = await setup()
    const hook = await t.byHook()
    expect(hook.status).toBe(202)
    const { runId: byHook } = await hook.json() as { runId: string }
    expect(await t.statusOf(byHook)).toBe("queued")
    const task = await t.byAgent()
    expect(await t.statusOf(task.id)).toBe("queued")
    expect(task.state).toBe("working") // to a caller elsewhere it is work not yet done
  })
})
