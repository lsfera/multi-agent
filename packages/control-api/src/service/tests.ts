import { specHash } from "@agent-platform/arc-llm"
import {
  type AgentTest,
  AgentTestSchema,
  ExpectationsSchema,
  type RunId,
  type TenantId
} from "@agent-platform/contracts"
import { Effect, Schema } from "effect"
import { randomUUID } from "node:crypto"
import type { ResourceRef } from "../domain/authz"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound, Unavailable } from "../domain/errors"
import { runId as makeRunId } from "../domain/ids"
import type { AgentTestsView, AgentTestView, JobView, User } from "../domain/types"
import { testVersion, typedVersion } from "../domain/versions"
import type {
  AgentTestRef,
  ApprovalStore,
  AuditStore,
  DefinitionStore,
  RunStore,
  TestRun,
  VersionStore
} from "../store/store"
import { keepable, testOutcome } from "./agent-tests"
import { allowed, ControllerTag, keepStarted, keepVersion, parse, require_, store } from "./core"
import { ownRun, runRef } from "./runs"
import { requireSkillsServed } from "./sources"
import { requireRoom } from "./turns"

// Tests kept from runs (docs/jobs.md#tests-kept-from-runs). A test is a version of kind `test`; an agent's test ids
// point at one. Running a test is a trial answered from its recording: the model is live, nothing reaches an API.

const agentRef = (tenant: TenantId, agentId: string): ResourceRef => ({ type: "Definition", id: agentId, tenant })

/** A test's whole content, read and decoded with today's schema. Big enough for a long chat, small enough for a run's input. */
const MAX_TEST_CHARS = 1_000_000

const KeepBody = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  expect: ExpectationsSchema
})

const expectProblem = (expect: typeof ExpectationsSchema.Type, end: Record<string, unknown>) => {
  const fields = Object.entries(expect)
  if (fields.length === 0) return "say what the end must hold: at least one field"
  if (fields.length > 20) return "no more than 20 expected fields"
  if (fields.some(([k, v]) => k.length > 60 || String(v.value).length > 2_000)) return "an expected field is too long"
  const missing = fields.find(([k]) => !Object.hasOwn(end, k))
  return missing ? `the run's end has no field ${missing[0]}` : undefined
}

/** Keeps a finished run as a test of its agent, under an id of the builder's (keeping it again makes a new version). */
export const keepTest = Effect.fn("api.keepTest")(function*(user: User, id: RunId, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, id })
  const run = yield* ownRun(user, id)
  yield* require_(user, "runs/read", runRef(run))
  yield* require_(user, "tests/write", agentRef(user.tenant, run.agentId))
  const asked = yield* parse(KeepBody, body)
  const { events, approvals } = yield* Effect.all(
    {
      events: store((s: RunStore) => s.listRunEvents(run.id)),
      approvals: store((s: ApprovalStore) => s.listRunApprovals(run.id))
    },
    { concurrency: "unbounded" }
  )
  const kept = keepable(run, events, approvals)
  if (!kept.ok) return yield* Effect.fail(new Conflict({ reason: kept.reason }))
  const problem = expectProblem(asked.expect, kept.end)
  if (problem) return yield* Effect.fail(new BadRequest({ reason: problem }))
  const test = yield* Schema.decodeUnknownEffect(AgentTestSchema)({
    id: asked.id,
    agentId: run.agentId,
    name: asked.name,
    fromRun: run.id,
    input: kept.input,
    recording: kept.recording,
    ends: kept.ends,
    expect: asked.expect
  }).pipe(
    Effect.mapError(() =>
      new BadRequest({ reason: "the id is lowercase letters, digits and dashes, and the name at most 100 characters" })
    )
  )
  if (JSON.stringify(test).length > MAX_TEST_CHARS) {
    return yield* Effect.fail(new Conflict({ reason: "this run is too large to keep as a test" }))
  }
  const version = testVersion(test)
  yield* keepVersion(user.tenant, user.id, version) // before anything points at it
  const at = yield* nowIso
  yield* store((s: DefinitionStore) =>
    s.saveAgentTest({
      tenant: user.tenant,
      agentId: run.agentId,
      id: test.id,
      version: version.hash,
      createdBy: user.id,
      createdAt: at
    })
  )
  yield* store((s: AuditStore) =>
    s.appendAudit({ runId: run.id, ts: at, step: "test.kept", outcome: `${run.agentId}/${test.id} by ${user.id}` })
  )
  return { id: test.id, version: version.hash }
})

/** A test as kept: its content is checked against its hash and read with today's schema. */
const contentOf = (ref: AgentTestRef) =>
  Effect.gen(function*() {
    const stored = yield* store((s: VersionStore) => s.getVersion(ref.tenant, "test", ref.version))
    if (!stored) {
      return yield* Effect.fail(
        new Unavailable({ cause: `test ${ref.agentId}/${ref.id} has no version`, lasting: true })
      )
    }
    const version = yield* typedVersion(stored)
    return version.kind === "test"
      ? version.content
      : yield* Effect.fail(new Unavailable({ cause: `${ref.version} is not a test`, lasting: true }))
  })

/** How many runs of a test against one agent version count: the latest few. */
const LATEST = 5

/** How a test's latest runs against this agent version went. */
const resultsOf = (test: AgentTest, ref: AgentTestRef, runs: readonly TestRun[], agentVersion: string | undefined) =>
  Effect.gen(function*() {
    const mine = runs.filter((r) =>
      r.testId === ref.id && r.testVersion === ref.version && r.agentVersion === agentVersion
    ).slice(0, LATEST)
    const latest = yield* Effect.forEach(mine, (r) =>
      Effect.map(
        Effect.all(
          { run: store((s: RunStore) => s.getRun(r.runId)), events: store((s: RunStore) => s.listRunEvents(r.runId)) },
          { concurrency: "unbounded" }
        ),
        ({ run, events }) => {
          const outcome = testOutcome(test, run, events)
          return {
            runId: r.runId,
            at: r.at,
            by: r.by,
            result: outcome.result,
            ...(outcome.result === "fail" ? { problems: outcome.problems } : {})
          }
        }
      ), { concurrency: "unbounded" })
    const count = (result: string) => latest.filter((l) => l.result === result).length
    return { passed: count("pass"), failed: count("fail"), running: count("running"), latest }
  })

/** The agent version a worker serves now, if one does. */
const servedVersion = (tenant: TenantId, agentId: string) =>
  Effect.map(
    store((s: DefinitionStore) => s.listAgents(tenant)),
    (agents) => agents.find((a) => a.id === agentId)?.specHash
  )

/** An agent's tests and how their latest runs went against the version a worker serves. */
export const listTests = Effect.fn("api.listTests")(function*(user: User, agentId: string) {
  yield* require_(user, "tests/read", agentRef(user.tenant, agentId))
  const { refs, runs, version, canWrite, canRun } = yield* Effect.all(
    {
      refs: store((s: DefinitionStore) => s.listAgentTests(user.tenant, agentId)),
      runs: store((s: DefinitionStore) => s.listTestRuns(user.tenant, agentId)),
      version: servedVersion(user.tenant, agentId),
      canWrite: allowed(user, "tests/write", agentRef(user.tenant, agentId)),
      canRun: allowed(user, "tests/run", agentRef(user.tenant, agentId))
    },
    { concurrency: "unbounded" }
  )
  const tests = yield* Effect.forEach(refs, (ref) =>
    Effect.gen(function*() {
      const test = yield* contentOf(ref)
      return {
        id: ref.id,
        name: test.name,
        version: ref.version,
        fromRun: test.fromRun,
        createdBy: ref.createdBy,
        createdAt: ref.createdAt,
        input: test.input,
        ends: test.ends,
        expect: test.expect,
        calls: test.recording.calls.length,
        replies: test.recording.replies.length,
        results: yield* resultsOf(test, ref, runs, version)
      } satisfies AgentTestView
    }), { concurrency: "unbounded" })
  return { agentId, ...(version ? { version } : {}), tests, canWrite, canRun } satisfies AgentTestsView
})

const RunBody = Schema.Struct({
  /** Which tests; all of them when not said. */
  tests: Schema.optional(Schema.Array(Schema.String)),
  /** How many times each: a live model does not answer the same way every time. */
  times: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 5 })))
})

/** Runs an agent's tests against the version a worker serves, as trials answered from their recordings. */
export const runTests = Effect.fn("api.runTests")(function*(user: User, agentId: string, body: unknown) {
  yield* Effect.annotateCurrentSpan({ userId: user.id, tenant: user.tenant, agentId })
  yield* require_(user, "tests/run", agentRef(user.tenant, agentId))
  const { tests: chosen, times = 1 } = yield* parse(RunBody, body)
  const agent = (yield* store((s: DefinitionStore) => s.listAgents(user.tenant))).find((a) => a.id === agentId)
  if (!agent) return yield* Effect.fail(new Conflict({ reason: "no worker serves this agent yet" }))
  if (!agent.specHash) {
    return yield* Effect.fail(new Conflict({ reason: "this agent has no versions, so its tests cannot be run" }))
  }
  const saved = (yield* store((s: DefinitionStore) => s.listAgentDefinitions(user.tenant))).find((d) =>
    d.id === agentId
  )
  if (saved && specHash(saved.spec) !== agent.specHash) {
    return yield* Effect.fail(
      new Conflict({ reason: "the worker has not picked up this version yet: try again shortly" })
    )
  }
  yield* requireSkillsServed(user.tenant, agentId)
  const refs = yield* store((s: DefinitionStore) => s.listAgentTests(user.tenant, agentId))
  const unknown = (chosen ?? []).find((id) => !refs.some((r) => r.id === id))
  if (unknown) return yield* Effect.fail(new NotFound())
  const picked = chosen ? refs.filter((r) => chosen.includes(r.id)) : refs
  if (picked.length === 0) return yield* Effect.fail(new Conflict({ reason: "this agent has no tests yet" }))
  const limits = yield* requireRoom(user.tenant)
  const controller = yield* ControllerTag
  const agentVersion = agent.specHash
  const runIds = yield* Effect.forEach(picked, (ref) =>
    Effect.gen(function*() {
      const test = yield* contentOf(ref)
      return yield* Effect.forEach(Array.from({ length: times }), () =>
        Effect.gen(function*() {
          const runId = makeRunId(`replay-${agentId}-${ref.id}-${yield* Effect.sync(() => randomUUID())}`)
          yield* controller.start(runId, {
            agentId,
            tenant: user.tenant,
            requester: user.id,
            input: test.input,
            trial: { agent: agentVersion },
            replay: { test: ref.version, recording: test.recording }
          })
          const at = yield* nowIso
          yield* keepStarted({
            id: runId,
            tenant: user.tenant,
            agentId,
            requester: user.id,
            startedAt: at,
            trial: true
          }, limits)
          yield* store((s: DefinitionStore) =>
            s.insertTestRun({
              tenant: user.tenant,
              agentId,
              testId: ref.id,
              testVersion: ref.version,
              agentVersion,
              runId,
              by: user.id,
              at
            })
          )
          return runId
        }))
    }))
  const at = yield* nowIso
  yield* store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, {
      ts: at,
      step: "tests.started",
      outcome: `${agentId} by ${user.id}: ${picked.length}x${times}`
    })
  )
  return { runIds: runIds.flat() }
})

export const deleteTest = Effect.fn("api.deleteTest")(function*(user: User, agentId: string, id: string) {
  yield* require_(user, "tests/write", agentRef(user.tenant, agentId))
  if (!(yield* store((s: DefinitionStore) => s.deleteAgentTest(user.tenant, agentId, id)))) {
    return yield* Effect.fail(new NotFound())
  }
  const at = yield* nowIso
  yield* store((s: AuditStore) =>
    s.appendTenantAudit(user.tenant, { ts: at, step: "test.removed", outcome: `${agentId}/${id} by ${user.id}` })
  )
  return { ok: true as const }
})

/** For the admission screen: how the agent's tests went against the agent version in a release. */
export const keptTestsFor = (user: User, agentId: string, agentVersion: string | undefined) =>
  Effect.gen(function*() {
    const { refs, runs, canRun } = yield* Effect.all(
      {
        refs: store((s: DefinitionStore) => s.listAgentTests(user.tenant, agentId)),
        runs: store((s: DefinitionStore) => s.listTestRuns(user.tenant, agentId)),
        canRun: allowed(user, "tests/run", agentRef(user.tenant, agentId))
      },
      { concurrency: "unbounded" }
    )
    if (refs.length === 0) return undefined
    const tests = yield* Effect.forEach(refs, (ref) =>
      Effect.gen(function*() {
        const test = yield* contentOf(ref)
        const { passed, failed, running } = yield* resultsOf(test, ref, runs, agentVersion)
        return { id: ref.id, name: test.name, passed, failed, running }
      }), { concurrency: "unbounded" })
    return { canRun, tests } satisfies NonNullable<JobView["keptTests"]>
  })
