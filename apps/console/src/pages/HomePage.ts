import { UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Html } from "effect/ui/html"
import { GetAgentTests, GetDefinitions, GetJobs, GetRuns } from "../api/queries"
import { pageHref } from "../nav"
import { AppRoute } from "../routes"
import { Badge, failureText, Loading, PageHeader, Problem, RunLink, when } from "../ui"
import { type BuildFacts, buildSteps, needsManager } from "./home"

type H = Html.H<never>

/** The way from no tools to an agent that runs for others, with the next step marked. */
const Checklist = (h: H, facts: BuildFacts) => {
  const steps = buildSteps(facts)
  const next = steps.find((s) => !s.done)
  return h.div.class("card").attr("aria-label", "build an agent").children(
    h.h3("Build an agent"),
    h.p.class("muted").children(
      next !== undefined
        ? "From tools to an agent that runs for others. Each step is checked from what the platform holds."
        : "Every step is done. Use it again for the next agent: each one goes the same way."
    ),
    h.ol.class("checklist").children(
      steps.map((s) =>
        h.li.key(s.id).class(s.done ? "done" : s === next ? "next" : undefined).children(
          h.span.class("check").attr("aria-hidden", "true").children(s.done ? "✓" : ""),
          h.div(
            h.span(
              h.strong(s.title),
              " ",
              s.done && h.span.class("muted").children(`done · ${s.status}`),
              s === next && h.span.class("badge", "badge-next").children("next")
            ),
            !s.done && h.div.class("muted").children(s.how),
            !s.done && h.div.class("row").children(
              s.links.map((l) => h.a.key(l.page).attr("href", pageHref(l.page)).children(l.label))
            )
          )
        )
      )
    )
  )
}

/**
 * Where a builder starts: what is waiting for them, and for a tenant administrator the way from no tools to an agent
 * that runs for others, with the next step marked.
 */
export const HomePage = Html.component({
  name: "HomePage",
  props: Schema.Struct({ user: UserSchema }),
  model: Schema.Null,
  message: Schema.Never,
  queries: {
    definitions: { query: GetDefinitions, args: () => ({}) },
    jobs: { query: GetJobs, args: () => ({}) },
    // Managers do not read runs; only a tenant administrator's page needs them.
    runs: { query: GetRuns, args: ({ props }) => props.user.roles.includes("tenant_admin") ? {} : undefined },
    tests: {
      queryMany: GetAgentTests,
      args: ($) =>
        $.props.user.roles.includes("tenant_admin") && AsyncResult.isSuccess($.queries.definitions)
          ? $.queries.definitions.value.agents.map((a) => ({ agentId: a.id }))
          : []
    }
  }
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) => {
    const admin = h.props.user.roles.includes("tenant_admin")
    const manager = h.props.user.roles.includes("manager")
    const { definitions, jobs, runs } = h.queries
    if (
      !AsyncResult.isSuccess(definitions) || !AsyncResult.isSuccess(jobs) || (admin && !AsyncResult.isSuccess(runs))
    ) {
      const failed = AsyncResult.isFailure(definitions)
        ? failureText(definitions)
        : AsyncResult.isFailure(jobs)
        ? failureText(jobs)
        : AsyncResult.isFailure(runs)
        ? failureText(runs)
        : undefined
      return h.section(PageHeader(h, "Start"), failed !== undefined ? Problem(h, failed) : Loading(h))
    }
    const allRuns = AsyncResult.isSuccess(runs) ? runs.value : []
    const facts: BuildFacts = {
      tools: definitions.value.tools.length,
      agents: definitions.value.agents.map((a) => a.id),
      runs: allRuns,
      // One agent's tests that cannot be read (it was just deleted, say) count as none rather than hiding the page.
      keptTests: h.queries.tests.reduce(
        (n, { result }) => n + (AsyncResult.isSuccess(result) ? result.value.tests.length : 0),
        0
      ),
      jobs: jobs.value
    }
    const waiting = manager ? needsManager(jobs.value) : []
    const recent = [...allRuns].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).slice(0, 5)
    return h.section(
      PageHeader(h, "Start"),
      manager && h.div.class("card").attr("aria-label", "waiting for a manager").children(
        h.h3("Waiting for a manager"),
        waiting.length === 0
          ? h.p.class("muted").children("No job waits for you: every job is admitted at its current release.")
          : h.ul.class("plain").children(waiting.map((j) =>
            h.li.key(j.id).children(
              h.strong(j.name),
              " ",
              h.span.class("muted").children(j.id),
              ` · ${
                j.admission.status === "stale"
                  ? "changed since it was admitted: admit it again to put it back in the catalog"
                  : "not admitted yet"
              }`,
              j.releaseTest !== undefined && [" · test of this release ", Badge(h, j.releaseTest.result)]
            )
          )),
        waiting.length > 0 && h.p(h.a.attr("href", AppRoute.Jobs.href()).children("Review them under Jobs"))
      ),
      admin && Checklist(h, facts),
      admin && h.h3("Latest runs"),
      admin && (recent.length === 0
        ? h.p.class("muted").children("No runs yet. A trial of an agent is the first.")
        : h.table(h.tbody(recent.map((r) =>
          h.tr.key(r.id).children(
            h.td(
              RunLink(h, r.id),
              r.trial === true && [" ", Badge(h, r.summary.test === undefined ? "trial" : "test")]
            ),
            h.td(r.agentId),
            h.td(Badge(h, r.status)),
            h.td(when(h, r.startedAt))
          )
        ))))
    )
  }
})
