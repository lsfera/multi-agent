import { expect, test } from "@playwright/test"
import { caption, keepVideo, openTab, pause, runJob, signIn, tour, untilEnded, visitMembers } from "./helpers"

// `pnpm demo patterns`: four patterns, each a lead and its team (agents/examples/patterns).

const patterns = [
  {
    id: "reply-review",
    video: "12-reflection",
    title: "Reflection: a drafter writes, a critic checks, the draft is redone until it passes"
  },
  {
    id: "front-desk",
    video: "13-routing",
    title: "Routing: the request goes to the one specialist that handles it"
  },
  {
    id: "management-pack",
    video: "14-plan-then-execute",
    title: "Plan then execute: a planner writes the plan, the lead runs it step by step"
  },
  {
    id: "credit-panel",
    video: "15-voting",
    title: "Voting: three assessors vote alone, the majority decides"
  }
]

for (const p of patterns) {
  test(p.video, async ({ page }, info) => {
    await signIn(page, "Dave (approver and operator, also a requester)")
    await caption(page, `Dave, an operator, opens Jobs. ${p.title}`)
    await pause(page, 2500)
    await runJob(page, p.id)
    await caption(page, "The lead is working: its team is started from its own tool, one run per member")
    const end = await untilEnded(page)
    expect(end).toBe("succeeded")
    await caption(page, "Done. The result, the team that did the work, and the record of every step")
    await tour(page)
    await visitMembers(page, 3)
    await caption(page, "Every run is a record: who asked, what the model said, what each member answered")
    await pause(page, 3000)
    await openTab(page, "Runs")
    await pause(page, 2500)
    await keepVideo(page, info, p.video)
  })
}
