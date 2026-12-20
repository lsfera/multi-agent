import { expect, test } from "@playwright/test"
import { caption, keepVideo, openTab, pause, signIn, signOut, tour, untilEnded } from "./helpers"

// Any demo platform, with internet: use case 08 (agents/examples/dependencies) reads DeepWiki, a public MCP server.
// Three people: the tenant admin grants the server, a manager admits the job, an operator runs it.

test("08-dependency-review", async ({ page }, info) => {
  await signIn(page, "Carol (tenant admin)")
  await caption(
    page,
    "A hosted MCP server from the reviewed catalog: DeepWiki. Nothing to install, nothing to run here"
  )
  await openTab(page, "Catalog")
  const card = page.getByLabel("server deepwiki")
  await card.scrollIntoViewIfNeeded()
  await pause(page, 3500)
  await card.getByRole("button", { name: "Review and install" }).click()
  await caption(page, "The tenant admin reviews what it is, how it connects and which tools it offers")
  for (let i = 0; i < 3; i++) {
    await pause(page, 3000)
    await card.getByRole("button", { name: "Next" }).click()
  }
  await caption(page, "Granting is recorded with a name and a reason")
  await card.getByPlaceholder("Why this server, and what you checked").pressSequentially(
    "public repositories only; the question and repo name are all it receives",
    { delay: 25 }
  )
  await pause(page, 1500)
  await card.getByRole("button", { name: "Grant and install" }).click()
  await pause(page, 3000)
  await signOut(page)

  await signIn(page, "Mia (manager)")
  await caption(page, "A manager admits the job's release, and says who may run it")
  await openTab(page, "Jobs")
  const job = page.getByLabel("job dependency-review", { exact: true })
  await job.scrollIntoViewIfNeeded()
  await pause(page, 2500)
  await job.getByRole("button", { name: "Admit to catalog" }).click()
  await pause(page, 2500)
  await job.getByLabel("view operator").check()
  await job.getByLabel("run operator").check()
  await pause(page, 2000)
  await job.getByRole("button", { name: "Save assignments" }).click()
  await expect(job).toContainText("admitted by mia")
  await pause(page, 2500)
  await signOut(page)

  await signIn(page, "Bob (operator)")
  await caption(page, "An operator runs it: is zod fit to adopt under the company's rules?")
  await openTab(page, "Jobs")
  const bobs = page.getByLabel("job dependency-review", { exact: true })
  await bobs.scrollIntoViewIfNeeded()
  await pause(page, 2000)
  await bobs.getByRole("button", { name: "Run now" }).click()
  await expect(page).toHaveURL(/#\/runs\//)
  expect(await untilEnded(page)).toBe("succeeded")
  await caption(page, "The verdict follows the dependency-review skill, with what DeepWiki said about the repository")
  await tour(page)
  await keepVideo(page, info, "08-dependency-review")
})
