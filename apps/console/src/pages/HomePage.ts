import { UserSchema } from "@agent-platform/contracts"
import { Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Html } from "effect/ui/html"
import { GetAgentTests, GetDefinitions, GetJobs, GetRuns } from "../api/queries"
import { pageHref } from "../nav"
import { AppRoute } from "../routes"
import { Badge, Cell, failureText, Loading, PageHeader, Problem, RunLink, when } from "../ui"
import { aboutRun } from "../words"
import { type BuildFacts, buildSteps, needsManager } from "./home"

type H = Html.H<never>

/** How many waiting jobs are named here; Jobs has them all. */
const SHOWN = 8

/** The way from no tools to an agent that runs for others, with the next step marked. */
const Checklist = (h: H, facts: BuildFacts) => {
  const steps = buildSteps(facts)
  const next = steps.find((s) => !s.done)
  return h.div.class("card").attr("aria-label", "build an agent").children(
    h.h2("Build an agent"),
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
        h.h2("Waiting for a manager"),
        h.p.class("muted").children(
          waiting.length === 0
            ? "No job waits for you: every job is admitted at its current release."
            : "These jobs run for nobody until you admit them. One that changed after it was admitted comes first."
        ),
        waiting.length > 0 && h.ul.class("plain").children(
          waiting.slice(0, SHOWN).map((j) =>
            h.li.key(j.id).children(
              h.a.attr("href", AppRoute.Jobs.href({ search: { find: j.id } })).children(j.name),
              " ",
              h.span.class("muted").children(
                `${j.id} · ${j.admission.status === "stale" ? "changed since it was admitted" : "not admitted yet"}`
              ),
              j.releaseTest !== undefined && [" · test of this release ", Badge(h, j.releaseTest.result)]
            )
          )
        ),
        waiting.length > 0 && h.div.children(
          h.a.attr("href", AppRoute.Jobs.href()).children(
            waiting.length > SHOWN ? `See all ${waiting.length} under Jobs` : "Open Jobs"
          )
        )
      ),
      admin && Checklist(h, facts),
      admin && h.h2("Latest runs"),
      admin && (recent.length === 0
        ? h.p.class("muted").children("No runs yet. A trial of an agent is the first.")
        : h.table.class("stack").children(
          h.thead(h.tr(
            ["Run", "About", "Agent", "Status", "Started"].map((c) => h.th.key(c).attr("scope", "col").children(c))
          )),
          h.tbody(recent.map((r) =>
            h.tr.key(r.id).children(
              Cell(h, "Run").children(
                RunLink(h, r.id),
                r.trial === true && [" ", Badge(h, r.summary.test === undefined ? "trial" : "test")]
              ),
              Cell(h, "About").children(aboutRun(r)),
              Cell(h, "Agent").children(r.agentId),
              Cell(h, "Status").children(Badge(h, r.status)),
              Cell(h, "Started").children(when(h, r.startedAt))
            )
          ))
        ))
    )
  }
})
