import { AgentTestViewSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Command, Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { DeleteTest, RunTests } from "../../api/commands"
import { GetAgentTests } from "../../api/queries"
import { runHref } from "../../routes"
import { short } from "../../short"
import { aria, Badge, ConfirmButton, failureText, Loading, Problem, RunLink } from "../../ui"
import { at, failedWith } from "./helpers"

// ---- Tests kept from the agent's runs ----

/** A live model does not answer the same way every time, so each test runs this many times. */
const TIMES = 3
const MATCH_TEXT = { equals: "is", same_items: "has the items", contains: "contains" } as const

type Test = typeof AgentTestViewSchema.Type
const checks = (t: Test) =>
  Object.entries(t.expect).map(([field, { match, value }]) => `${field} ${MATCH_TEXT[match]} ${value}`).join("; ")

const TestRowMessage = UiSchema.TaggedEnum({
  ClickedRun: {},
  ConfirmedRemove: {},
  Failed: { reason: Schema.String }
})
const TestRowEvents = UiSchema.TaggedEnum({ AskedToRun: {} })

/** One test: what it checks, what it answers from, and how its latest runs went. */
const TestRow = Html.component({
  name: "TestRow",
  props: Schema.Struct({
    agentId: Schema.String,
    test: AgentTestViewSchema,
    canRun: Schema.Boolean,
    canWrite: Schema.Boolean
  }),
  model: Schema.Struct({ error: Schema.NullOr(Schema.String) }),
  message: TestRowMessage,
  events: TestRowEvents
}).make({
  init: () => ({ error: null }),
  update: {
    ClickedRun: ($) => $.emit(TestRowEvents.AskedToRun()),
    ConfirmedRemove: ($) =>
      $.evolve({ error: null }).run(
        DeleteTest.make({ agentId: $.props.agentId, testId: $.props.test.id }).pipe(Command.match({
          onSuccess: () => Component.noop,
          onFailure: failedWith(TestRowMessage.Failed)
        }))
      ),
    Failed: ($, { reason }) => $.evolve({ error: reason })
  },
  view: (h, m) => {
    const t = h.props.test
    const r = t.results
    const done = r.passed + r.failed
    const problems = [...new Set(r.latest.flatMap((x) => x.problems ?? []))]
    return h.div.class("test").attr("aria-label", `test ${t.id}`).children(
      h.div(
        h.strong(t.name),
        " ",
        h.span.class("muted").children(t.id),
        " ",
        done > 0 && Badge(h, r.failed === 0 ? "pass" : "fail"),
        " ",
        h.span.class("muted").children(
          (done === 0 && r.running === 0 ? "not run yet" : `passed ${r.passed} of ${done}`) +
            (r.running > 0 ? ` · ${r.running} running` : "")
        )
      ),
      h.div.class("muted").children(
        `Checks ${t.ends.of === "write" ? `what it would send to ${t.ends.tool}` : "the answer"}: ${
          checks(t)
        } · answers `
          + `from ${t.calls} tool ${t.calls === 1 ? "call" : "calls"}${
            t.replies > 0 ? ` and ${t.replies} ${t.replies === 1 ? "reply" : "replies"}` : ""
          } · kept by ${t.createdBy} from `,
        RunLink(h, t.fromRun)
      ),
      ...problems.map((p) => h.div.key(p).class("error").children(p)),
      r.latest.length > 0 && h.div.class("muted").children(
        "Latest: ",
        ...r.latest.map((x) =>
          h.a.key(x.runId).class("latest").attrs({ href: runHref(x.runId), title: x.runId }).children(x.result)
        )
      ),
      h.div.class("row").children(
        h.props.canRun && h.button.attr("type", "button").on("click", TestRowMessage.ClickedRun())
          .children(`Run ${TIMES} times`),
        h.props.canWrite && ConfirmButton(h, {
          key: "remove",
          props: { label: "Remove", confirm: "Click again to remove this test", busy: h.isRunning(DeleteTest) },
          onEmit: { Confirmed: () => TestRowMessage.ConfirmedRemove() }
        })
      ),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error)
    )
  }
})

const AgentTestsMessage = UiSchema.TaggedEnum({
  ClickedRunAll: {},
  AskedToRun: { testId: Schema.String },
  SucceededRunTests: { started: Schema.Number },
  Failed: { reason: Schema.String }
})

/** An agent's tests, kept from its runs, and how they went against the version the worker serves. */
export const AgentTests = Html.component({
  name: "AgentTests",
  props: Schema.Struct({ agentId: Schema.String }),
  model: Schema.Struct({ message: Schema.NullOr(Schema.String), error: Schema.NullOr(Schema.String) }),
  message: AgentTestsMessage,
  queries: { view: { query: GetAgentTests, args: ($) => ({ agentId: $.props.agentId }) } }
}).make({
  init: () => ({ message: null, error: null }),
  update: (() => {
    const run = (agentId: string, tests?: ReadonlyArray<string>) =>
      RunTests.make({ agentId, ...(tests ? { tests } : {}), times: TIMES }).pipe(Command.match({
        onSuccess: ({ runIds }) => AgentTestsMessage.SucceededRunTests({ started: runIds.length }),
        onFailure: failedWith(AgentTestsMessage.Failed)
      }))
    return {
      ClickedRunAll: ($) => $.run(run($.props.agentId)),
      AskedToRun: ($, { testId }) => $.run(run($.props.agentId, [testId])),
      SucceededRunTests: ($, { started }) => $.evolve({ message: `Started ${started} test runs.`, error: null }),
      Failed: ($, { reason }) => $.evolve({ error: reason })
    }
  })(),
  view: (h, m) => {
    const { agentId } = h.props
    const result = h.queries.view
    const v = AsyncResult.isSuccess(result) ? result.value : undefined
    return h.div.class("card").attr("aria-label", `tests of ${agentId}`).children(
      h.h3("Tests"),
      AsyncResult.isFailure(result) && Problem(h, failureText(result)),
      AsyncResult.isInitial(result) && Loading(h),
      v !== undefined && v.tests.length === 0 && h.p.class("muted").children(
        "No tests yet. Open a run of this agent that answered, or a trial that stopped at a write, and keep it as a "
          + "test."
      ),
      v !== undefined && v.tests.length > 0 && v.version === undefined &&
        h.p.class("muted").children("No worker serves this agent, so its tests cannot run."),
      v?.version !== undefined && v.tests.length > 0 && h.p.class("muted").children(
        `Results are for version ${short(v.version)}, the one the worker serves. Each test answers from its recording: `
          + "the model is live, nothing is sent to any system."
      ),
      ...(v?.tests ?? []).map((test) =>
        TestRow(h, {
          key: `test:${test.id}`,
          props: {
            agentId,
            test,
            canRun: v?.canRun === true && v.version !== undefined,
            canWrite: v?.canWrite === true
          },
          onEmit: { AskedToRun: () => AgentTestsMessage.AskedToRun({ testId: test.id }) }
        })
      ),
      m.message !== null && h.p.class("muted").attr("role", "status").children(m.message),
      m.error !== null && h.p.class("error").attr("role", "alert").children(m.error),
      v?.canRun === true && v.version !== undefined && v.tests.length > 0 && h.div.class("row").children(
        h.button.class("primary").attr("type", "button").disabled(h.isRunning(RunTests))
          .on("click", AgentTestsMessage.ClickedRunAll()).children(`Run all (${TIMES} times each)`)
      )
    )
  }
})
