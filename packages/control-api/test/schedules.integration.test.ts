import { startTemporal } from "@agent-platform/testing"
import { Client, Connection } from "@temporalio/client"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it, vi } from "vitest"
import { createTemporalController, decodeJob } from "../src"
import type { SchedulesNotSet } from "../src/domain/errors"
import { runId as runIdOf, tenantId } from "../src/domain/ids"
import { jobHash } from "../src/domain/jobs"

// Runs against a real Temporal server started for these tests.
// No worker is needed: we check what Temporal stored (schedule definition, state, started workflow), not what a run does.
const temporal = await startTemporal()
const address = temporal.address
afterAll(() => temporal.stop())
const queue = `jobs-test-${randomUUID()}`
const run = <A>(e: Effect.Effect<A, unknown>) => Effect.runPromise(e)
const acme = tenantId("acme")

describe("Temporal schedules and manual starts", () => {
  const ids: string[] = []
  const mk = (over: Record<string, unknown> = {}) => {
    const id = `t-${randomUUID().slice(0, 8)}`
    ids.push(id)
    return run(
      decodeJob({
        id,
        tenant: "acme",
        name: "T",
        agentId: "a",
        input: { x: 1 },
        manual: true,
        schedule: { every: "1h", overlap: "skip" },
        ...over
      })
    )
  }
  afterAll(async () => {
    const client = new Client({ connection: await Connection.connect({ address }) })
    for (const id of ids) await client.schedule.getHandle(`job-${id}`).delete().catch(() => undefined)
  })

  it("creates a schedule that starts agentRun with the schedule as requester, then updates it without changing paused state", async () => {
    const controller = await createTemporalController(address, queue)
    const job = await mk()
    const release = { id: "sha256:r" }
    await run(controller.syncSchedules([{ job, approvalWaivers: [], release }]))
    const client = new Client({ connection: await Connection.connect({ address }) })
    const handle = client.schedule.getHandle(`job-${job.id}`)
    const first = await handle.describe()
    expect(first.action).toMatchObject({ type: "startWorkflow", workflowType: "agentRun", taskQueue: `${queue}.acme` })
    expect((first.action as { args: unknown[] }).args[0]).toEqual({
      agentId: "a",
      tenant: "acme",
      requester: `schedule:${job.id}`,
      input: { x: 1 },
      jobId: job.id,
      jobVersion: jobHash(job),
      release,
      approvalWaivers: []
    })
    expect(first.state.paused).toBe(false)

    await run(controller.setSchedulePaused(job.id, acme, true, "test"))
    await run(
      controller.syncSchedules([{
        job: { ...job, schedule: { every: "2h", overlap: "buffer_one" } },
        approvalWaivers: ["payments.refund"],
        release
      }])
    ) // a git change and a new waiver
    const second = await handle.describe()
    expect(second.state.paused).toBe(true) // operators' pause survives a redeploy
    expect(second.spec.intervals?.[0]?.every).toBe(2 * 3_600_000)
    expect((await run(controller.scheduleStates([job.id], acme)))[job.id]).toMatchObject({ paused: true })
    expect((second.action as { args: Array<{ approvalWaivers: string[] }> }).args[0]!.approvalWaivers).toEqual([
      "payments.refund"
    ])
  })

  // Ten side by side: without the second look most of their pauses are lost (about 8 in 10), so it does not pass by chance.
  it("keeps a pause and a resume made straight after a write of the same schedule", async () => {
    const each = await Promise.all(Array.from({ length: 10 }, async (_, i) => {
      // A scope each, so that each reconcile writes its own schedule and leaves the others.
      const controller = await createTemporalController(address, queue, `straight-${i}`)
      const job = await mk()
      const write = () => run(controller.syncSchedules([{ job, approvalWaivers: [], release: { id: "sha256:r" } }]))
      await write()
      const afterAWrite = async (paused: boolean) => {
        await write()
        await run(controller.setSchedulePaused(job.id, acme, paused, "test"))
        return (await run(controller.scheduleStates([job.id], acme)))[job.id]!.paused
      }
      return [await afterAWrite(true), await afterAWrite(false)]
    }))
    expect(each).toEqual(Array.from({ length: 10 }, () => [true, false]))
  })

  it("leaves the schedules of another platform on the same Temporal alone", async () => {
    const first = await createTemporalController(address, queue, "first")
    const second = await createTemporalController(address, queue, "second")
    const unscoped = await createTemporalController(address, queue)
    const job = await mk()
    await run(first.syncSchedules([{ job, approvalWaivers: [], release: { id: "sha256:r" } }]))
    // Temporal's list of schedules lags: wait until it shows this one, or the others could not delete it anyway.
    const client = new Client({ connection: await Connection.connect({ address }) })
    await vi.waitFor(async () => {
      const ids: string[] = []
      for await (const s of client.schedule.list()) ids.push(s.scheduleId)
      expect(ids).toContain(`@first.job-${job.id}`)
    }, { timeout: 30_000, interval: 200 })
    // Neither has any job: each deletes only what is its own.
    await run(second.syncSchedules([]))
    await run(unscoped.syncSchedules([]))
    expect(Object.keys(await run(first.scheduleStates([job.id], acme)))).toEqual([job.id])
    await vi.waitFor(async () => {
      await run(first.syncSchedules([]))
      expect(await run(first.scheduleStates([job.id], acme))).toEqual({})
    }, { timeout: 30_000, interval: 500 })
  })

  it("refuses a scope that is not a plain name", async () => {
    await expect(createTemporalController(address, queue, "a job-")).rejects.toThrow("not a schedule scope")
  })

  it("starts paused when the job says so, and deletes schedules of removed jobs", async () => {
    const controller = await createTemporalController(address, queue)
    const keep = await mk()
    const paused = await mk({ schedule: { every: "1h", overlap: "skip", startPaused: true } })
    const scheduled = (job: typeof keep) => ({ job, approvalWaivers: [], release: { id: "sha256:r" } })
    await run(controller.syncSchedules([scheduled(keep), scheduled(paused)]))
    expect((await run(controller.scheduleStates([paused.id], acme)))[paused.id]?.paused).toBe(true)
    // Temporal's list of schedules lags: a reconcile deletes only what it names.
    const client = new Client({ connection: await Connection.connect({ address }) })
    await vi.waitFor(async () => {
      const ids: string[] = []
      for await (const s of client.schedule.list()) ids.push(s.scheduleId)
      expect(ids).toContain(`job-${paused.id}`)
    }, { timeout: 30_000, interval: 200 })
    await run(controller.syncSchedules([scheduled(keep)]))
    expect(await run(controller.scheduleStates([paused.id], acme))).toEqual({})
    expect(Object.keys(await run(controller.scheduleStates([keep.id], acme)))).toEqual([keep.id])
  })

  it("has nothing to do for a stray schedule that is already gone, though Temporal still lists it", async () => {
    const controller = await createTemporalController(address, queue, "gone")
    const jobs = await Promise.all(Array.from({ length: 5 }, () => mk()))
    await run(controller.syncSchedules(jobs.map((job) => ({ job, approvalWaivers: [], release: { id: "sha256:r" } }))))
    const client = new Client({ connection: await Connection.connect({ address }) })
    const listed = async () => {
      const ids: string[] = []
      for await (const s of client.schedule.list()) ids.push(s.scheduleId)
      return ids.filter((id) => id.startsWith("@gone."))
    }
    await vi.waitFor(async () => expect(await listed()).toHaveLength(jobs.length), { timeout: 30_000, interval: 200 })
    // Two instances find the same strays: whoever comes second is told there is no such schedule.
    await Promise.all([run(controller.syncSchedules([])), run(controller.syncSchedules([]))])
    expect(await run(controller.scheduleStates(jobs.map((j) => j.id), acme))).toEqual({})
  })

  it("sets every other job's schedule when Temporal refuses one, then says which", async () => {
    const controller = await createTemporalController(address, queue)
    const good = await mk()
    // Past the checks a saved job gets (cron.ts): as if one had slipped through.
    const refused = { ...(await mk()), schedule: { cron: "61 * * * *", timezone: "UTC", overlap: "skip" as const } }
    const release = { id: "sha256:r" }
    const outcome = await Effect.runPromise(Effect.result(controller.syncSchedules([
      { job: refused, approvalWaivers: [], release },
      { job: good, approvalWaivers: [], release }
    ])))
    expect(outcome._tag).toBe("Failure")
    expect((outcome as { failure: SchedulesNotSet }).failure).toMatchObject({
      message: `schedules not set for ${refused.id}`,
      tenants: new Set(["acme"])
    })
    const client = new Client({ connection: await Connection.connect({ address }) })
    expect((await client.schedule.getHandle(`job-${good.id}`).describe()).state.paused).toBe(false)
  })

  it("starts a run with run id == workflow id", async () => {
    const controller = await createTemporalController(address, queue)
    const runId = `run-${randomUUID()}`
    await run(
      controller.start(runIdOf(runId), { agentId: "a", tenant: tenantId("acme"), requester: "bob", input: { x: 1 } })
    )
    const client = new Client({ connection: await Connection.connect({ address }) })
    const handle = client.workflow.getHandle(runId)
    const d = await handle.describe()
    expect(d.type).toBe("agentRun")
    expect(d.status.name).toBe("RUNNING")
    expect(d.taskQueue).toBe(`${queue}.acme`)
    await handle.terminate("test done")
  })

  it("puts each tenant's runs on that tenant's own queue", async () => {
    const controller = await createTemporalController(address, queue)
    const client = new Client({ connection: await Connection.connect({ address }) })
    for (const tenant of ["acme", "globex"]) {
      const id = `run-${randomUUID()}`
      await run(controller.start(runIdOf(id), { agentId: "a", tenant: tenantId(tenant), requester: "bob", input: {} }))
      const handle = client.workflow.getHandle(id)
      expect((await handle.describe()).taskQueue).toBe(`${queue}.${tenant}`)
      await handle.terminate("test done")
    }
  })
})
