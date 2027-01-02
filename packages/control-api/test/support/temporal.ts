import type { JobId, RunId } from "@agent-platform/contracts"
import { Client, Connection, ScheduleNotFoundError, WorkflowNotFoundError } from "@temporalio/client"
import { Effect } from "effect"
import { randomUUID } from "node:crypto"
import { inject } from "vitest"
import { createTemporalController, demoData, type RunController } from "../../src"

// The real Temporal of the run (global-temporal.ts), as a test uses it: a namespace of its own, the real controller on
// it, and a probe that reads back what Temporal stored. No worker runs: a test checks what the API asked Temporal for.

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms))
const json = (p: { data?: Uint8Array | null } | undefined): unknown =>
  p?.data ? JSON.parse(Buffer.from(p.data).toString()) : undefined

/** What a run was started with: the workflow's id (the run id) and its arguments. */
export type StartedRun = { runId: RunId } & Record<string, any>

/** Makes a namespace, and waits until runs can be started and listed in it. */
export async function makeNamespace(connection: Connection, namespace: string): Promise<Client> {
  await connection.workflowService.registerNamespace({
    namespace,
    workflowExecutionRetentionPeriod: { seconds: 86_400 as never }
  })
  const client = new Client({ connection, namespace })
  // A new namespace is not known to every part of the server at once.
  for (let i = 0;; i++) {
    try {
      await client.workflow.list({ pageSize: 1 })[Symbol.asyncIterator]().next()
      break
    } catch (e) {
      if (i > 100) throw e
      await pause(100)
    }
  }
  return client
}

/**
 * Waits until Temporal serves the schedules of a new namespace. A schedule is a workflow of Temporal's own, and the
 * worker that runs it starts some time after the namespace was made: 2 s on a quiet server, over 10 s when many
 * namespaces are made at once, as by these tests. Until then a schedule can be made and listed, but whoever asks what
 * state it is in gets no answer, and the API gives up after 10 s.
 */
export async function untilServed({ connection, options: { namespace } }: Client): Promise<void> {
  for (let i = 0; i < 600; i++) {
    const { pollers } = await connection.workflowService.describeTaskQueue({
      namespace,
      taskQueue: { name: "temporal-sys-per-ns-tq" },
      taskQueueType: 1 // workflow
    })
    if (pollers?.length) return
    await pause(50)
  }
  throw new Error(`Temporal does not serve the schedules of ${namespace}`)
}

export async function freshTemporal() {
  const address = inject("temporalAddress")
  const namespace = `t${randomUUID().replaceAll("-", "").slice(0, 12)}`
  const client = await makeNamespace(await Connection.connect({ address }), namespace)
  const real: RunController = await createTemporalController(address, "agent-runs-test", undefined, namespace)

  // Temporal's list is written some time after a schedule is made or deleted, and it is what a reconcile reads to find
  // what to delete: a job withdrawn before it is named keeps its schedule until the check that follows
  // (`retrySchedules`, which no test's API runs by itself). So a test's reconcile ends when the list names what it set
  // and nothing else. The second half is what makes the first true: a job's schedule has the same id each time it is
  // made, so a deleted one that is still named would pass for the next.
  const untilListed = async (done: (named: ReadonlySet<string>) => boolean) => {
    let named = new Set<string>()
    for (let i = 0; i < 400; i++) {
      named = new Set()
      for await (const s of client.schedule.list()) {
        named.add(s.scheduleId)
      }
      if (done(named)) return
      await pause(50)
    }
    throw new Error(`Temporal's list does not catch up: it names ${[...named].join(", ") || "no schedule"}`)
  }
  // Only a test that asks about a schedule it made waits for Temporal to serve them.
  let scheduled = false
  let served: Promise<void> | undefined
  const answering = Effect.suspend(() =>
    scheduled ? Effect.promise(() => (served ??= untilServed(client))) : Effect.void
  )
  const controller: RunController = {
    ...real,
    scheduleStates: (jobIds, tenant) => Effect.andThen(answering, real.scheduleStates(jobIds, tenant)),
    setSchedulePaused: (jobId, tenant, paused, note) =>
      Effect.andThen(answering, real.setSchedulePaused(jobId, tenant, paused, note)),
    syncSchedules: (jobs, tenant) => {
      // Of every tenant, also when one is named: they share this namespace, and all of theirs are set.
      const wanted = new Set(jobs.filter((j) => j.job.schedule).map((j) => `job-${j.job.id}`))
      const nothingElse = (named: ReadonlySet<string>) => [...named].every((id) => wanted.has(id))
      const set = Effect.suspend(() => {
        scheduled ||= wanted.size > 0
        return real.syncSchedules(jobs, tenant)
      })
      // `answering` first: setting a schedule that is there already asks for its state too.
      return Effect.andThen(answering, set).pipe(
        Effect.tap(() => Effect.promise(() => untilListed((n) => n.size === wanted.size && nothingElse(n)))),
        // Where one job's schedule cannot be set, what was to be deleted was deleted all the same.
        Effect.tapError((e) =>
          e._tag === "SchedulesNotSet" ? Effect.promise(() => untilListed(nothingElse)) : Effect.void
        )
      )
    }
  }

  const startedOnce = async (): Promise<StartedRun[]> => {
    const found: Array<{ workflowId: string; startTime: Date }> = []
    for await (const w of client.workflow.list({ query: `WorkflowType = "agentRun"` })) {
      found.push({ workflowId: w.workflowId, startTime: w.startTime })
    }
    found.sort((a, b) => a.startTime.getTime() - b.startTime.getTime() || a.workflowId.localeCompare(b.workflowId))
    return Promise.all(found.map(async ({ workflowId }) => {
      const history = await client.workflow.getHandle(workflowId).fetchHistory()
      const first = history.events?.find((e) => e.workflowExecutionStartedEventAttributes)
      const args = json(first?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0]) as Record<string, any>
      return { runId: workflowId as RunId, ...args }
    }))
  }

  const probe = {
    /** The runs started, oldest first, as they were asked for. Visibility is eventual: read until it stops changing. */
    started: async (): Promise<StartedRun[]> => {
      let last = await startedOnce()
      for (let i = 0; i < 20; i++) {
        await pause(60)
        const next = await startedOnce()
        if (JSON.stringify(next) === JSON.stringify(last)) return next
        last = next
      }
      return last
    },
    /** The signals a run was sent, by name, in order. */
    signals: async (runId: RunId, name: string): Promise<unknown[]> => {
      const history = await client.workflow.getHandle(runId).fetchHistory().catch((e) => {
        if (e instanceof WorkflowNotFoundError) return undefined // never started: no signals
        throw e
      })
      return (history?.events ?? []).flatMap((e) => {
        const s = e.workflowExecutionSignaledEventAttributes
        return s?.signalName === name ? [json(s.input?.payloads?.[0])] : []
      })
    },
    /** Ends a run's workflow, as a finished run is. */
    close: (runId: RunId) => client.workflow.getHandle(runId).terminate("test: the run is over"),
    /** The schedules there are, by job id, with what each starts. */
    schedules: async (): Promise<Array<{ jobId: JobId; paused: boolean; args: Record<string, any> }>> => {
      type Row = { jobId: JobId; paused: boolean; args: Record<string, any> }
      const once = async (): Promise<Row[]> => {
        const out: Row[] = []
        for await (const s of client.schedule.list()) {
          try {
            await Effect.runPromise(answering)
            const d = await client.schedule.getHandle(s.scheduleId).describe()
            const args = (d.action as { args?: unknown[] }).args?.[0] as Record<string, any>
            out.push({ jobId: s.scheduleId.replace(/^job-/, "") as JobId, paused: d.state.paused, args })
          } catch (e) {
            if (!(e instanceof ScheduleNotFoundError)) throw e // else: deleted between the list and the describe
          }
        }
        return out.sort((a, b) => a.jobId.localeCompare(b.jobId))
      }
      // The list is eventually consistent, like the workflow list: read until it stops changing.
      let last = await once()
      for (let i = 0; i < 20; i++) {
        await pause(100)
        const next = await once()
        if (JSON.stringify(next) === JSON.stringify(last)) return next
        last = next
      }
      return last
    },
    client
  }
  return { controller, probe }
}

/**
 * Starts a workflow for each run the sample data holds, as a deployment has one for every run still going: an approval
 * is decided only while its run's workflow is open, and the decision is a signal to that workflow.
 */
export const openSampleRuns = async (controller: RunController) => {
  for (const run of demoData(0).runs) {
    await Effect.runPromise(controller.start(run.id, {
      agentId: run.agentId,
      tenant: run.tenant,
      requester: run.requester,
      input: {}
    }))
  }
}
