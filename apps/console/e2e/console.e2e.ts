import { expect, type Locator, type Page, test } from "@playwright/test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createZipArchive, ZipEntry } from "node:zlib"

async function signIn(page: Page, displayName: string) {
  await page.goto("/")
  await page.getByRole("button", { name: displayName }).click()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
}

/** As when somebody comes back to the window: the browser gives the focus again to what had it. */
const comeBackTo = (place: Locator) =>
  place.evaluate((e: HTMLElement) => {
    e.blur()
    e.focus()
  })

test("sign-in lists the demo accounts and shows only the tabs the roles allow", async ({ page }) => {
  await signIn(page, "Alice (approver)")
  const nav = page.getByRole("navigation")
  await expect(nav.getByRole("link", { name: "Approvals" })).toBeVisible()
  await expect(nav.getByRole("link", { name: "Runs" })).toBeVisible()
  await expect(nav.getByRole("link", { name: "Tenant settings" })).toHaveCount(0)
  await page.getByRole("button", { name: "Sign out" }).click()
  await expect(page.getByRole("heading", { name: /Sign in/ })).toBeVisible()
})

test("the dashboard counts what runs came to, narrowed by its address, for a manager too", async ({ page }) => {
  await signIn(page, "Mia (manager)")
  await page.getByRole("navigation").getByRole("link", { name: "Dashboard" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Dashboard" })).toBeVisible()
  await expect(page.getByText("1 succeeded, 1 not ended.")).toBeVisible()
  await expect(page.getByText("of 1 that ended")).toBeVisible()
  // With the keyboard, slot by slot; and every number again in a table.
  const chart = page.getByRole("group", { name: /^How runs ended/ })
  const said = chart.getByRole("status")
  await chart.focus()
  await expect(said).toBeEmpty() // the focus alone opens nothing
  await page.keyboard.press("Shift+Tab")
  await page.keyboard.press("Tab")
  await expect(said).toContainText("so far")
  await page.keyboard.press("Home")
  await expect(chart.getByRole("status")).not.toContainText("so far")
  await page.keyboard.press("Escape")
  await expect(said).toBeEmpty()
  // With the pointer: what it says goes with it, and does not open again when the window is come back to.
  await chart.click()
  await expect(said).not.toBeEmpty()
  await page.mouse.move(5, 5)
  await expect(said).toBeEmpty()
  await comeBackTo(chart)
  await expect(said).toBeEmpty()
  const figure = page.getByRole("figure").filter({ hasText: "How runs ended" })
  await figure.getByText("As a table").click()
  await expect(figure.getByRole("row")).toHaveCount(25)
  await page.getByRole("link", { name: "7 days" }).click()
  await expect(figure.getByRole("row")).toHaveCount(8)
  // A manager may not read runs, so nothing here leads to them.
  const agent = page.getByRole("row", { name: /refund-agent/ })
  await expect(agent.getByRole("link")).toHaveCount(1)
  await agent.getByRole("link", { name: "refund-agent" }).click()
  await expect(page).toHaveURL(/#\/dashboard\?period=7d&agent=refund-agent$/)
  await page.reload()
  await expect(page.getByText("Only the agent refund-agent.")).toBeVisible()
  await expect(page.getByRole("link", { name: "7 days" })).toHaveAttribute("aria-current", "true")
  await page.goto("/#/dashboard?agent=nobody")
  await expect(page.getByText("Nothing ran in this time.")).toBeVisible()
  await page.setViewportSize({ width: 390, height: 800 })
  await page.getByRole("link", { name: "Show every agent" }).click()
  await expect(page.getByText("1 succeeded, 1 not ended.")).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test("the dashboard leads an operator to the runs it counted", async ({ page }) => {
  await signIn(page, "Bob (operator)")
  await page.goto("/#/dashboard")
  await page.getByRole("link", { name: "2: open the newest runs of refund-agent" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible()
  await expect(page.getByLabel("Find a run")).toHaveValue("refund-agent")
  await expect(page.getByRole("link", { name: "run-2" })).toBeVisible()
})

test("whoever runs the platform sees every tenant's numbers and nothing else, and nobody else sees them", async ({ page }) => {
  await signIn(page, "Olga (runs the platform)")
  await expect(page.getByRole("heading", { level: 1, name: "Installation" })).toBeVisible()
  await expect(page.getByRole("navigation").getByRole("link")).toHaveText(["Installation"])
  await expect(page.getByRole("heading", { level: 2, name: "Pools of worker machines" })).toBeVisible()
  // The same tenant's line in both tables: what it has going, and what its runs came to.
  await expect(page.getByRole("row", { name: /^acme/ })).toHaveCount(2)
  await expect(page.getByRole("main")).not.toContainText("refund-agent")
  await page.getByRole("link", { name: "7 days" }).click()
  await expect(page).toHaveURL(/#\/installation\?period=7d$/)
  await expect(page.getByRole("link", { name: "7 days" })).toHaveAttribute("aria-current", "true")
  await page.setViewportSize({ width: 390, height: 800 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  // Another page's address leads back here, and this one's leads a tenant admin to theirs.
  await page.goto("/#/runs")
  await expect(page.getByRole("heading", { level: 1, name: "Installation" })).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole("button", { name: "Sign out" }).click()
  await signIn(page, "Carol (tenant admin)")
  await page.goto("/#/installation")
  await expect(page.getByRole("navigation").getByRole("link", { name: "Installation" })).toHaveCount(0)
  await expect(page.getByRole("heading", { level: 1, name: "Installation" })).toHaveCount(0)
})

test("separation of duties: a requester cannot approve their own request", async ({ page }) => {
  await signIn(page, "Dave (approver and operator, also a requester)")
  // It is said before anything is pressed, and there is nothing to press. (The API refuses it too: its own tests.)
  await expect(page.getByText("payments.refund").first()).toBeVisible()
  await expect(page.getByText("You asked for this yourself, and separation of duties is on")).toBeVisible()
  await expect(page.getByRole("button", { name: "Approve", exact: true })).toHaveCount(0)
  await expect(page.getByRole("button", { name: "Reject" })).toHaveCount(0)
  // The run is a click away from what is asked.
  await page.getByRole("link", { name: "See what the run did so far" }).click()
  await expect(page).toHaveURL(/#\/runs\/run-1$/)
})

test("with a keyboard and on a phone: the menu is skipped, opened and closed", async ({ page }) => {
  await signIn(page, "Alice (approver)")
  const skip = page.getByRole("button", { name: "Skip the menu" })
  await skip.focus()
  await page.keyboard.press("Enter")
  await expect(page.getByRole("main")).toBeFocused()
  await page.setViewportSize({ width: 390, height: 800 })
  const nav = page.getByRole("navigation")
  const menu = page.getByRole("button", { name: /^Menu/ })
  await expect(nav).toBeHidden()
  await expect(menu).toHaveAttribute("aria-expanded", "false")
  await menu.click()
  await nav.getByRole("link", { name: "Runs" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible()
  await expect(nav).toBeHidden() // the page that was asked for is what is seen
  // Nothing is wider than the screen.
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
})

test("while the organization is moved, every page says so, and then where it is", async ({ page }) => {
  let move: object | undefined
  await page.route("**/api/me", async (route) => {
    const answer = await route.fetch()
    await route.fulfill({ response: answer, json: { ...await answer.json(), ...(move && { move }) } })
  })
  await signIn(page, "Alice (approver)")
  const notice = page.getByRole("status").filter({ hasText: "Your organization" })
  await expect(notice).toHaveCount(0)
  move = { state: "paused", since: "2026-12-25T10:00:00.000Z" }
  await page.reload()
  await expect(notice).toContainText("is being moved to another installation")
  await expect(notice.getByRole("link")).toHaveCount(0)
  move = { state: "moved", since: "2026-12-25T11:00:00.000Z", to: "https://own.example" }
  await page.reload()
  await page.getByRole("navigation").getByRole("link", { name: "Runs" }).click()
  await expect(notice).toContainText("has moved")
  await expect(notice.getByRole("link", { name: "Go to its new address" })).toHaveAttribute(
    "href",
    "https://own.example"
  )
})

test("while the platform does not answer, a page keeps what it shows, says so, and goes on by itself", async ({ page }) => {
  let away = false
  /** What was asked for and got no answer. */
  const unanswered: string[] = []
  await page.route((url) => /^\/(api|auth)\//.test(url.pathname), async (route) => {
    if (!away) return route.fallback()
    unanswered.push(route.request().method())
    await route.fulfill({ status: 503, json: { error: "temporarily unavailable" } })
  })
  await signIn(page, "Alice (approver)")
  const notice = page.getByRole("status").filter({ hasText: "The platform is not answering." })
  const request = page.getByText("payments.refund").first()
  await expect(request).toBeVisible()
  await expect(notice).toHaveCount(0)
  away = true
  // A change is asked for once, and whoever asked is told that it may have been made.
  await page.getByRole("button", { name: "Approve", exact: true }).first().click()
  await expect(page.getByText("Look whether this was done before you do it again.")).toBeVisible()
  await expect(notice).toBeVisible()
  await expect(request).toBeVisible()
  expect(unanswered.filter((method) => method !== "GET")).toEqual(["POST"])
  away = false
  await expect(notice).toHaveCount(0)
  await expect(request).toBeVisible()
  // Who opens the console meanwhile stays signed in.
  away = true
  await page.reload()
  await expect(notice).toBeVisible()
  away = false
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
  await expect(notice).toHaveCount(0)
  // And who is not signed in is let in once it answers.
  await page.getByRole("button", { name: "Sign out" }).click()
  away = true
  await page.reload()
  await expect(page.getByText("The platform cannot be reached.")).toBeVisible()
  away = false
  await expect(page.getByRole("button", { name: "Alice (approver)" })).toBeVisible()
})

test("approver approves a pending request and it moves to history", async ({ page }) => {
  await signIn(page, "Alice (approver)")
  await expect(page.getByText("order-123")).toBeVisible()
  await expect(page.getByText(/Asked .* If nobody answers in the next \d+ min, it is not done and the run ends\./))
    .toBeVisible()
  // How many wait is on the menu, seen from any page.
  const nav = page.getByRole("navigation")
  await expect(nav.getByRole("link", { name: "Approvals 1 waiting" })).toBeVisible()
  // Folded away, the menu still tells of it, once.
  await nav.getByRole("button", { name: "Work", exact: true }).click()
  await expect(nav.getByRole("link", { name: "Approvals 1 waiting" })).toBeVisible() // this page
  await nav.getByRole("link", { name: "Dashboard" }).click()
  await expect(nav.getByRole("link", { name: /^Approvals/ })).toBeHidden()
  await nav.getByRole("button", { name: "Work 1 waiting" }).click()
  await nav.getByRole("link", { name: "Approvals 1 waiting" }).click()
  await expect(nav.getByRole("button", { name: "Work", exact: true })).toBeVisible()
  await page.getByPlaceholder("Reason (optional)").fill("checked with customer")
  await page.getByRole("button", { name: "Approve", exact: true }).click()
  await expect(page.getByText("Nothing is waiting.")).toBeVisible()
  await expect(page.getByRole("status").filter({ hasText: "You approved payments.refund for run run-1" })).toBeVisible()
  await expect(page.getByRole("navigation").getByRole("link", { name: "Approvals", exact: true })).toBeVisible()
  const row = page.getByRole("row", { name: /run-1/ })
  await expect(row).toContainText("approved")
  await expect(row).toContainText("checked with customer")
  // The run is a link: its page has an address, which a reload keeps and Back leaves.
  await row.getByRole("link", { name: "run-1" }).click()
  await expect(page).toHaveURL(/#\/runs\/run-1$/)
  await expect(page).toHaveTitle("Run run-1 · Agent platform")
  await page.reload()
  await expect(page.getByRole("heading", { name: /run-1/ })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole("heading", { name: "Approvals waiting for you" })).toBeVisible()
})

test("operator inspects a run and kills it with two clicks", async ({ page }) => {
  await signIn(page, "Bob (operator)")
  // The list narrows to what is looked for.
  await page.getByRole("button", { name: /Trials and tests/ }).click()
  await expect(page.getByText("No run matches.")).toBeVisible()
  await page.getByRole("button", { name: /^All/ }).click()
  await page.getByLabel("Find a run").fill("erin")
  await expect(page.getByRole("row", { name: /run-1/ })).toHaveCount(0)
  // A run that is not in the list, by its whole id: the list holds the newest only.
  await page.getByLabel("Find a run").fill("run-refund-check-1700000000000-abcd")
  await expect(page.getByRole("link", { name: /run-refund-check-1700000000000-abcd/ })).toBeVisible()
  await page.getByLabel("Find a run").fill("")
  await page.getByRole("row", { name: /run-1/ }).click()
  await expect(page.getByRole("button", { name: /approval\.requested/ })).toBeVisible()
  // The timeline says more of what is pointed at, and stops when the pointer leaves, or at Escape.
  const step = page.locator("button.tl-row").first()
  const tip = page.getByRole("tooltip")
  await step.click()
  await expect(tip).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(tip).toHaveCount(0)
  await page.mouse.move(5, 5)
  await comeBackTo(step)
  await expect(tip).toHaveCount(0)
  await step.hover()
  await expect(tip).toBeVisible()
  await page.mouse.move(5, 5)
  await expect(tip).toHaveCount(0)
  const kill = page.getByRole("button", { name: "Kill run" })
  await kill.click()
  await expect(page.getByRole("button", { name: "Click again to kill this run" })).toBeVisible()
  await page.getByRole("button", { name: "Click again to kill this run" }).click()
  await expect(page.getByText("Kill requested.")).toBeVisible()
})

test("runs: a job's run goes by the job's name and what it was started with, on two lines", async ({ page, request }) => {
  const unique = "83b306b1-6aa7-489b-8a3f-e4eecb1c3f30"
  const runId = `run-refund-check-${unique}`
  const version = (n: number) => `sha256:${String(n).repeat(64)}`
  const report = async (path: string, data: unknown) =>
    expect(
      (await request.post(`http://localhost:8787/internal/${path}`, {
        headers: { "x-ingest-token": "dev-ingest" },
        data
      }))
        .status()
    ).toBe(200)
  const startedAt = new Date(Date.now() - 1000).toISOString()
  // As a worker reports it: its summary has the versions it is held to, and what it was given is in its record.
  await report("runs", {
    id: runId,
    tenant: "acme",
    agentId: "refund-agent",
    requester: "dave",
    status: "cancelled",
    outcome: "input_timeout",
    startedAt,
    summary: { spec: version(1), release: version(2), job: version(3), outcome: "input_timeout" }
  })
  await report("events", {
    id: `${runId}:in`,
    runId,
    ts: startedAt,
    attempt: 1,
    kind: "input",
    agentId: "refund-agent",
    requester: "dave",
    input: { message: `Is order-77 paid back? ${"It was damaged. ".repeat(30)}` }
  })
  await signIn(page, "Bob (operator)")
  const row = page.getByRole("row", { name: /order-77/ })
  // An operator who may not see the job yet is told its id only.
  await expect(row.getByRole("link", { name: "refund-check 83b306b1" })).toHaveAttribute("title", runId)
  await expect(row).toContainText("input timeout")
  await expect(page.getByRole("row", { name: /order-123/ })).toContainText("Order id: order-123 · Amount: 120")
  await expect(page.getByRole("main")).not.toContainText("sha256")
  expect((await row.boundingBox())!.height).toBeLessThan(70)
  // Found by what it is about, and by its whole id.
  for (const words of ["order-77", unique]) {
    await page.getByLabel("Find a run").fill(words)
    await expect(page.locator("tbody tr")).toHaveCount(1)
  }
  await row.click()
  await expect(page.getByRole("heading", { name: runId })).toBeVisible()
  await expect(page.getByRole("main")).toContainText(`Versionsagent ${"1".repeat(12)} · release ${"2".repeat(12)}`)
  await page.getByRole("button", { name: "Sign out" }).click()
  await signIn(page, "Carol (tenant admin)")
  await expect(page.getByRole("link", { name: "Nightly refund check 83b306b1" })).toBeVisible()
})

test("tenant admin changes separation of duties and the amount cap", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)")
  // A tenant administrator starts on the way to an agent, each step checked from what the platform holds.
  await expect(page.getByRole("heading", { name: "Build an agent" })).toBeVisible()
  await expect(page.getByLabel("build an agent").getByRole("listitem")).toHaveCount(7)
  await expect(page.getByLabel("build an agent")).toContainText("next")
  await page.getByRole("navigation").getByRole("link", { name: "Tenant settings" }).click()
  await expect(page.getByRole("heading", { name: "Tenant settings" })).toBeVisible()
  await expect(page.getByText("Nobody: approvers find it in the console, when they look.")).toBeVisible()
  const box = page.getByRole("checkbox", { name: "Separation of duties: nobody can approve their own request" })
  await expect(box).toBeChecked()
  await box.uncheck()
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
  await box.check()
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
  const cap = page.getByLabel("Most one tool call may move")
  await expect(cap).toHaveValue("1000")
  await cap.fill("2.5")
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("The limit must be a whole number, 0 or more.")).toBeVisible()
  await cap.fill("250")
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
  await page.reload()
  await page.getByRole("navigation").getByRole("link", { name: "Tenant settings" }).click()
  await expect(page.getByLabel("Most one tool call may move")).toHaveValue("250")
  // Turned off, the number is kept and the input waits for it to be turned back on.
  const capped = page.getByRole("checkbox", { name: "Cap what one tool call may move" })
  await capped.uncheck()
  await expect(page.getByLabel("Most one tool call may move")).toBeDisabled()
  await expect(page.getByText("The approver is the only check on the amount.")).toBeVisible()
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
  await page.reload()
  await page.getByRole("navigation").getByRole("link", { name: "Tenant settings" }).click()
  await expect(page.getByRole("checkbox", { name: "Cap what one tool call may move" })).not.toBeChecked()
  await expect(page.getByLabel("Most one tool call may move")).toHaveValue("250")
  // Back to the default, as other tests expect it.
  await page.getByRole("checkbox", { name: "Cap what one tool call may move" }).check()
  await page.getByLabel("Most one tool call may move").fill("1000")
  await page.getByRole("button", { name: "Save" }).click()
  await expect(page.getByText("Saved.")).toBeVisible()
})

test("a tenant admin forgets an agent that git no longer has, but not one a job here runs", async ({ page, request }) => {
  const register = (id: string) =>
    request.post("http://localhost:8787/internal/agents", {
      headers: { "x-ingest-token": "dev-ingest" },
      data: {
        tenant: "acme",
        id,
        name: "Left behind",
        description: "Was in git",
        riskTier: "standard",
        tools: [],
        limits: { maxSteps: 4, approvalTimeoutMs: 60_000 }
      }
    })
  expect((await register("left-behind")).ok()).toBe(true)
  await signIn(page, "Carol (tenant admin)")
  await page.getByRole("navigation").getByRole("link", { name: "Agents", exact: true }).click()
  // What an agent from git may call is read here, on a click.
  const used = page.getByLabel("agent refund-agent")
  await used.getByText("What it may use").click()
  await expect(used.getByRole("row", { name: /payments\.refund/ })).toContainText("changes something")
  const card = page.getByLabel("agent left-behind")
  await card.getByText("Where it comes from").click()
  await card.getByRole("button", { name: "Forget" }).click()
  await card.getByRole("button", { name: "Click again to forget this agent" }).click()
  await expect(card).toHaveCount(0)
  await expect(page.getByRole("status").filter({ hasText: "Forgot left-behind." })).toBeVisible()
  // A worker that still serves it brings it back.
  expect((await register("left-behind")).ok()).toBe(true)
  await expect(card).toBeVisible()
  await used.getByText("Where it comes from").click()
  await used.getByRole("button", { name: "Forget" }).click()
  await used.getByRole("button", { name: "Click again to forget this agent" }).click()
  await expect(used.getByRole("alert")).toContainText("job refund-check uses this agent")
})

test("catalog: a manager admits a job with role assignments, then each role can do only what it was given", async ({ page }) => {
  // Before admission nobody but managers and tenant admins can even see the job.
  await signIn(page, "Bob (operator)")
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click()
  await expect(page.getByText("No jobs are visible to you.")).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Mia (manager)")
  // A manager starts on what waits for a manager.
  const waiting = page.getByLabel("waiting for a manager")
  await expect(waiting).toContainText("refund-check")
  await expect(waiting).toContainText("not admitted yet")
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click()
  const card = page.getByLabel("job refund-check")
  await expect(card).toContainText("not admitted")
  await expect(card).toContainText("not running until a manager admits this job")
  await expect(card.getByRole("button", { name: "Run now" })).toHaveCount(0) // managers admit; they do not get run rights by being managers
  await expect(card).toContainText(/Release\s*[0-9a-f]{12} · not admitted/)
  await card.getByRole("button", { name: "Admit to catalog" }).click()
  await expect(card).toContainText(/You are admitting release [0-9a-f]{12}/)
  await card.getByLabel("view operator").check()
  await card.getByLabel("run operator").check()
  await card.getByLabel("edit tenant admin").check()
  await card.getByLabel("view tenant admin").check()
  await card.getByLabel("waive approval payments.refund").check()
  await card.getByRole("button", { name: "Save assignments" }).click()
  await expect(card).toContainText("admitted by mia")
  await expect(card).toContainText(/Admitted versions\s*release [0-9a-f]{12} · job [0-9a-f]{12}/)
  await expect(card).toContainText("Approval waived")
  await expect(card).toContainText("payments.refund (scheduled runs only")
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Bob (operator)")
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click()
  const bobCard = page.getByLabel("job refund-check")
  await expect(bobCard).toContainText("cron 0 2 * * * (Europe/Rome)")
  await expect(bobCard.getByRole("button", { name: "Pause schedule" })).toHaveCount(0) // edit was not granted to operators
  await bobCard.getByRole("button", { name: "Run now" }).click()
  // The run's page opens, with its own address. The run is on record from its start, though no worker here takes it up.
  await expect(page).toHaveURL(/#\/runs\/run-refund-check-/)
  await expect(page.getByRole("heading", { name: /run-refund-check-.* running/ })).toBeVisible()
  await expect(page.getByText("Nothing has happened yet.")).toBeVisible()
  await page.goBack()
  await expect(page.getByLabel("job refund-check")).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Carol (tenant admin)")
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click()
  const carolCard = page.getByLabel("job refund-check")
  await expect(carolCard.getByRole("button", { name: "Run now" })).toHaveCount(0) // run was not granted to tenant admins
  await carolCard.getByRole("button", { name: "Pause schedule" }).click()
  await expect(carolCard.getByRole("button", { name: "Resume schedule" })).toBeVisible()
  await carolCard.getByRole("button", { name: "Resume schedule" }).click()
  await expect(carolCard.getByRole("button", { name: "Pause schedule" })).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Alice (approver)")
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click()
  await expect(page.getByText("No jobs are visible to you.")).toBeVisible() // approvers were not given view
})

test("another tenant sees none of acme's data", async ({ page }) => {
  await signIn(page, "Zed (other tenant)")
  await page.getByRole("navigation").getByRole("link", { name: "Runs" }).click()
  await expect(page.getByText("No runs yet.")).toBeVisible()
})

test("live updates: a new approval appears without waiting for the poll", async ({ page, request }) => {
  await signIn(page, "Alice (approver)")
  await expect(page.getByText("Nothing is waiting.")).toBeVisible()
  // The safety-net poll is 30 s, so seeing this inside 5 s means the server-sent event did it.
  const report = (path: string, data: unknown) =>
    request.post(`http://localhost:8787/internal${path}`, { headers: { "x-ingest-token": "dev-ingest" }, data })
  const run = await report("/runs", {
    id: "run-live",
    tenant: "acme",
    agentId: "refund-agent",
    status: "waiting_approval",
    startedAt: new Date().toISOString(),
    requester: "erin",
    summary: {}
  })
  expect(run.status()).toBe(200)
  const res = await report("/approvals", {
    id: "appr-run-live-1",
    runId: "run-live",
    tenant: "acme",
    requester: "erin",
    amount: 20,
    status: "pending",
    tool: "payments.refund",
    summary: { orderId: "order-live", amount: 20 }
  })
  expect(res.status()).toBe(200)
  await expect(page.getByText("order-live")).toBeVisible({ timeout: 5000 })
  // A worker of before does not say how long the run waits: no time is made up for it.
  await expect(page.getByText(/^Asked just now/)).toBeVisible()
  await expect(page.getByText(/If nobody answers/)).toHaveCount(0)
})

test("tenant admin reviews, connects and grants a catalog server, and can remove it", async ({ page, request }) => {
  await signIn(page, "Carol (tenant admin)")
  await page.getByRole("navigation").getByRole("link", { name: "Catalog" }).click()
  const card = page.getByLabel("server fake-kb")
  await expect(card).toContainText("not installed")
  await card.getByRole("button", { name: "Review and install" }).click()
  await expect(card).toContainText("@sha256:")
  await expect(card).toContainText("the platform's own network, with its database, and the internet")
  await card.getByRole("button", { name: "Next" }).click()
  await card.getByLabel("mcp.fake-kb.password").selectOption({ index: 1 }) // the first of the tenant's secret names
  await card.getByRole("button", { name: "Next" }).click()
  await expect(card).toContainText("kb.search")
  await card.getByRole("button", { name: "Next" }).click()
  await expect(card.getByRole("button", { name: "Grant and install" })).toBeDisabled()
  await card.getByPlaceholder("Why this server, and what you checked").fill("reads public articles only")
  await card.getByRole("button", { name: "Grant and install" }).click()
  await expect(card).toContainText("installing")
  await expect(card).toContainText("reads public articles only")

  // Stands in for the installer, which needs Docker: what it reports shows up without a reload.
  const headers = { "x-installer-token": "dev-installer" }
  const base = "http://localhost:8787/installer"
  const [grant] = await (await request.get(`${base}/grants`, { headers })).json() as Array<{ revision: number }>
  const server = { tenant: "acme", serverId: "fake-kb", revision: grant!.revision }
  const says = async (host: string, state: Record<string, unknown>) => {
    const res = await request.post(`${base}/hosts`, { headers, data: { host, servers: [{ ...server, ...state }] } })
    expect(res.status()).toBe(200)
  }
  const ready = { phase: "ready", steps: ["server started"], url: "http://127.0.0.1:1/mcp", healthy: true }
  await says("host-a", ready)
  await expect(card.getByText("installed", { exact: true })).toBeVisible()
  await expect(card).toContainText("server started")
  // One machine is all there is to say; a second one is named, and what is wrong there.
  await expect(card.getByLabel("machines")).toHaveCount(0)
  await says("host-b", { phase: "failed", steps: [], detail: "image: no such image" })
  await expect(card.getByText("installed on 1 of 2 machines")).toBeVisible()
  const machines = card.getByLabel("machines")
  await expect(machines).toContainText("host-a: installed")
  await expect(machines).toContainText("host-b: install failed: image: no such image")

  await card.getByRole("button", { name: "Remove" }).click()
  await card.getByRole("button", { name: "Click again to remove this server" }).click()
  await expect(card).toContainText("removing")
})

test("a manager binds a key for one job and sees where each key comes from", async ({ page }) => {
  await signIn(page, "Mia (manager)")
  await page.getByRole("navigation").getByRole("link", { name: "Keys" }).click()
  const tenant = page.getByLabel("Tenant", { exact: true }).getByRole("row", { name: "llm.anthropic.apiKey" })
  await expect(tenant).toContainText("llm-default from organization")
  await expect(tenant).toContainText("not yours to set")
  // The jobs are folded: most use what is set above them.
  await page.getByLabel("Find a job").fill("refund-check")
  await page.getByText("nothing of its own: it uses what is set above").click()
  const job = page.getByLabel(/^Job /).first().getByRole("row", { name: "llm.anthropic.apiKey" })
  await job.getByLabel("secret for llm.anthropic.apiKey").selectOption("llm-acme")
  await expect(job).toContainText("llm-acme from job")
})

test("apis: a tenant admin makes an integration from an OpenAPI document, choosing what it offers", async ({ page }) => {
  const document = {
    openapi: "3.0.3",
    info: { title: "Parcels" },
    servers: [{ url: "https://api.parcels.example/v1" }],
    paths: {
      "/parcels": {
        get: {
          operationId: "listParcels",
          summary: "List parcels",
          parameters: [
            { name: "sentAfter", in: "query", required: true, schema: { type: "integer" } },
            { name: "state", in: "query", schema: { type: "string", enum: ["late", "delivered"] } }
          ]
        },
        post: { operationId: "createParcel" },
        delete: { operationId: "removeParcel" }
      },
      "/search": {
        get: {
          operationId: "searchParcels",
          parameters: [{ name: "x-trace", in: "header", required: true, schema: { type: "string" } }]
        }
      },
      "/charges": {
        post: {
          operationId: "charge",
          requestBody: {
            content: {
              "application/x-www-form-urlencoded": {
                schema: {
                  type: "object",
                  required: ["mode"],
                  properties: {
                    mode: { type: "string", enum: ["payment", "setup"] },
                    note: { type: "string" },
                    items: {
                      type: "array",
                      items: {
                        type: "object",
                        properties: { name: { type: "string" }, unit_amount: { type: "integer" } }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }
  await signIn(page, "Carol (tenant admin)")
  await page.getByRole("navigation").getByRole("link", { name: "APIs" }).click()
  await page.getByRole("button", { name: "New API integration" }).click()
  const wizard = page.getByLabel("new integration", { exact: true })
  const next = wizard.getByRole("button", { name: "Next" })
  await wizard.getByLabel("OpenAPI document").fill(JSON.stringify(document))
  await wizard.getByRole("button", { name: "Read document" }).click()
  await wizard.getByLabel("Name").fill("parcels")
  await next.click()
  await expect(next).toBeDisabled() // nothing is offered until it is ticked
  await expect(wizard.getByRole("checkbox", { name: /searchParcels/ })).toBeDisabled()
  await wizard.getByRole("checkbox", { name: /listParcels/ }).check()
  await wizard.getByRole("checkbox", { name: /createParcel/ }).check()
  await wizard.getByRole("checkbox", { name: /charge/ }).check()
  await next.click()
  await wizard.getByRole("group", { name: "listParcels" }).getByLabel("Description").fill("Parcels on their way")
  const create = wizard.getByRole("group", { name: "createParcel" })
  await expect(create).toContainText("a person approves every call")

  // A form encoded body with a list: the agent gives a name and an amount in units, sent in cents; mode is fixed.
  const charge = wizard.getByRole("group", { name: "charge" })
  await charge.getByLabel("use of mode").selectOption("fixed")
  await expect(next).toBeDisabled() // a fixed value must be given
  await charge.getByLabel("value of mode").selectOption("payment")
  await charge.getByLabel("use of note").selectOption("left")
  await charge.getByLabel("use of items[0][name]").selectOption("offered")
  await charge.getByLabel("name of items[0][name]").fill("item")
  await charge.getByLabel("use of items[0][unit_amount]").selectOption("offered")
  await charge.getByLabel("name of items[0][unit_amount]").fill("amount")
  await charge.getByLabel("items[0][unit_amount] required").check()
  await charge.getByLabel("scale of items[0][unit_amount]").selectOption("100")
  await charge.getByLabel("money at stake in charge").selectOption("amount")
  await charge.getByLabel("answer fields kept by charge").fill("id, url")
  await next.click()
  await wizard.getByLabel("This API needs a subscription key").check()
  await expect(next).toBeDisabled()
  await wizard.getByLabel("how the key is sent").selectOption("bearer")
  await wizard.getByLabel("Secret").selectOption("api-acme-parcels")
  await next.click()
  await wizard.getByRole("button", { name: "Save integration" }).click()

  const card = page.getByLabel("integration parcels")
  await expect(card).toContainText("Parcels on their way")
  await expect(card).toContainText("changes something")
  await expect(card).toContainText("Key api-acme-parcels as Authorization: bearer")
  await expect(card.getByRole("link", { name: "api-acme-parcels" })).toHaveAttribute("href", "#/keys") // the key, on its page
  await expect(card).toContainText("Fixed: mode = payment")
  await expect(card).toContainText("amount → items[0][unit_amount] (×100)")
  await expect(card).toContainText("Keeps from the answer: id, url")

  // A read is asked by hand; what changes something has no such button. The test has no worker, so the first answer is
  // the platform's own, and the others are made up.
  await card.getByText("Operations", { exact: true }).click()
  await expect(card.getByRole("button", { name: /^Try it/ })).toHaveCount(1)
  await card.getByRole("button", { name: "Try it: parcels.listParcels" }).click()
  const trying = card.getByRole("form", { name: "try parcels.listParcels" })
  const askIt = trying.getByRole("button", { name: "Ask it" })
  await askIt.click()
  await expect(trying.getByRole("alert")).toHaveText("sentAfter is needed")
  await trying.getByLabel("sentAfter").fill("soon")
  await askIt.click()
  await expect(trying.getByRole("alert")).toHaveText("sentAfter must be a whole number")
  await trying.getByLabel("sentAfter").fill("20261201")
  await trying.getByLabel("state").selectOption("late")
  await askIt.click()
  await expect(trying.getByRole("alert")).toContainText("No worker of your organization took this up")
  const answers = [{ ok: false, reason: "refused", status: 401 }, { ok: true, answer: "[{\"id\":\"P-1\"}]" }]
  const asked: unknown[] = []
  await page.route("**/api/integrations/parcels/try", (route) => {
    asked.push(route.request().postDataJSON())
    return route.fulfill({ json: answers.shift() })
  })
  await askIt.click()
  await expect(trying.getByRole("alert")).toHaveText("The API refused the call with 401: the key is missing or wrong.")
  await askIt.click()
  await expect(trying.getByLabel("answer of parcels.listParcels")).toContainText("\"id\": \"P-1\"")
  await expect(trying.getByRole("alert")).toHaveCount(0)
  expect(asked[0]).toEqual({ tool: "parcels.listParcels", args: { sentAfter: 20261201, state: "late" } })
  await card.getByRole("button", { name: "Close: parcels.listParcels" }).click()
  await expect(trying).toHaveCount(0)

  // Changed without its document: the words, the sensitivity, and an operation taken away.
  await card.getByRole("button", { name: "Edit" }).click()
  const form = page.getByLabel("edit integration parcels")
  const on = form.getByRole("button", { name: "Next" })
  await expect(form.getByLabel("Name")).toBeDisabled()
  await expect(form.getByLabel("Base URL")).toHaveValue("https://api.parcels.example/v1")
  await on.click()
  await expect(form.getByRole("checkbox")).toHaveCount(3)
  await form.getByRole("checkbox", { name: /createParcel/ }).uncheck()
  await on.click()
  const listed = form.getByRole("group", { name: "listParcels" })
  await expect(listed.getByLabel("Description")).toHaveValue("Parcels on their way")
  await listed.getByLabel("Description").fill("Parcels not delivered yet")
  await expect(form.getByRole("group", { name: "charge" })).toContainText("Fixed: mode = payment")
  await on.click()
  await expect(form.getByLabel("Secret")).toHaveValue("api-acme-parcels")
  await on.click()
  await form.getByRole("button", { name: "Save integration" }).click()
  await expect(card).toContainText("Parcels not delivered yet")
  await expect(card).toContainText("2 offered, 1 change something")
  await expect(card).toContainText("changed by carol")
  await expect(card).toContainText("amount → items[0][unit_amount] (×100)")

  // Changed with a newer document: what was chosen is still so, one operation is gone and another can be added.
  const { "/search": _, ...paths } = document.paths
  const newer = {
    ...document,
    paths: {
      ...paths,
      "/parcels": { post: { operationId: "createParcel" } },
      "/late": { get: { operationId: "lateParcels", summary: "Late parcels" } }
    }
  }
  await card.getByRole("button", { name: "Edit" }).click()
  await form.getByLabel("OpenAPI document").fill(JSON.stringify(newer))
  await expect(on).toBeDisabled() // not past a document that is not read yet
  await form.getByRole("button", { name: "Read document" }).click()
  await on.click()
  await expect(form).toContainText("The document no longer has listParcels")
  await expect(form.getByRole("checkbox", { name: /charge/ })).toBeChecked()
  await expect(form.getByRole("checkbox", { name: /createParcel/ })).not.toBeChecked()
  await form.getByRole("checkbox", { name: /lateParcels/ }).check()
  await on.click()
  const charged = form.getByRole("group", { name: "charge" })
  await expect(charged.getByLabel("value of mode")).toHaveValue("payment")
  await expect(charged.getByLabel("use of note")).toHaveValue("left")
  await expect(charged.getByLabel("name of items[0][unit_amount]")).toHaveValue("amount")
  await expect(charged.getByLabel("scale of items[0][unit_amount]")).toHaveValue("100")
  await expect(charged.getByLabel("money at stake in charge")).toHaveValue("amount")
  await expect(charged.getByLabel("answer fields kept by charge")).toHaveValue("id, url")
  await on.click()
  await on.click()
  await form.getByRole("button", { name: "Save integration" }).click()
  await expect(card).toContainText("Late parcels")
  await expect(card).not.toContainText("Parcels not delivered yet")
  await expect(card).toContainText("Fixed: mode = payment")

  await card.getByRole("button", { name: "Delete" }).click()
  await card.getByRole("button", { name: "Click again to delete this integration" }).click()
  await expect(page.getByText("No API integrations yet.")).toBeVisible()
})

test("agents and jobs made in the console: a tenant admin writes them and a manager sees what they do", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "APIs" }).click()
  await page.getByRole("button", { name: "New API integration" }).click()
  const wizard = page.getByLabel("new integration", { exact: true })
  const next = wizard.getByRole("button", { name: "Next" })
  await wizard.getByLabel("OpenAPI document").fill(JSON.stringify({
    openapi: "3.0.3",
    info: { title: "Stock" },
    paths: { "/items": { get: { operationId: "listItems", summary: "List items" } } }
  }))
  await wizard.getByRole("button", { name: "Read document" }).click()
  await wizard.getByLabel("Name").fill("stock")
  await wizard.getByLabel("Base URL").fill("https://stock.example")
  await next.click()
  await wizard.getByRole("checkbox", { name: /listItems/ }).check()
  await next.click()
  await next.click()
  await next.click()
  await wizard.getByRole("button", { name: "Save integration" }).click()
  await expect(page.getByLabel("integration stock")).toContainText("No agent uses it")

  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "New agent" }).click()
  const agent = page.getByLabel("new agent", { exact: true })
  const save = agent.getByRole("button", { name: "Save agent" })
  // A new agent comes filled in, so it can be saved as it stands.
  await expect(agent.getByLabel("Id", { exact: true })).toHaveValue("assistant")
  await expect(agent.getByLabel("Name", { exact: true })).toHaveValue("Assistant")
  await expect(save).toBeEnabled()
  await agent.getByLabel("Id", { exact: true }).fill("stock-helper")
  await agent.getByLabel("Name", { exact: true }).fill("Stock helper")
  await agent.getByLabel("Instructions").fill("")
  await expect(save).toBeDisabled() // no instructions
  await agent.getByLabel("Instructions").fill("Say which items are out of stock.")
  await agent.getByRole("checkbox", { name: /stock\.listItems/ }).check()
  await agent.getByLabel("Model provider").selectOption("ollama")
  await agent.getByLabel("Model", { exact: true }).fill("stand-in")
  await save.click()
  const made = page.getByLabel("agent stock-helper")
  await expect(made).toContainText("waiting for the worker")
  await expect(made).toContainText(/version [0-9a-f]{12}/)

  // Whoever is about to delete the API sees who needs it.
  await nav.getByRole("link", { name: "APIs" }).click()
  const api = page.getByLabel("integration stock")
  await expect(api).toContainText("Used by stock-helper")
  await api.getByRole("button", { name: "Delete" }).click()
  await expect(api.getByRole("button", { name: "Click again to delete: 1 agent will stop working" })).toBeVisible()

  await nav.getByRole("link", { name: "Jobs" }).click()
  await page.getByRole("button", { name: "New job" }).click()
  const job = page.getByLabel("new job", { exact: true })
  // Picking the agent names the job after it and asks something of it.
  await job.getByLabel("Agent").selectOption("stock-helper")
  await expect(job.getByLabel("Id", { exact: true })).toHaveValue("stock-helper")
  await expect(job.getByLabel("Name", { exact: true })).toHaveValue("Stock helper")
  await expect(job.getByLabel("input 1 value")).toHaveValue("What needs attention today?")
  await job.getByLabel("Id", { exact: true }).fill("daily-stock")
  await job.getByLabel("Name", { exact: true }).fill("Daily stock")
  await job.getByLabel("input 1 value").fill("What is out of stock?")
  await job.getByRole("button", { name: "Add expected field" }).click()
  await expect(job.getByRole("button", { name: "Save job" })).toBeDisabled() // a field without a name
  await job.getByLabel("expected 1 name").fill("answer")
  await job.getByLabel("expected 1 value").fill("I-1")
  // At set times, and when Stripe says a payment page was paid.
  await job.getByLabel("Repeat").selectOption("cron")
  await job.getByLabel("cron line").fill("0 25 * * 1-5")
  await job.getByLabel("timezone").fill("Europe/Rome")
  await job.getByLabel("Started by a webhook").check()
  const hook = job.getByLabel("webhook", { exact: true })
  await hook.getByLabel("Sent by").selectOption("stripe")
  await hook.getByLabel("Event type").fill("checkout.session.completed")
  await hook.getByLabel("Checked with the secret").selectOption("hook-acme-stripe") // scopes.json, hookSecrets
  await hook.getByRole("button", { name: "Add event field" }).click()
  await hook.getByLabel("event field 1 name").fill("client_reference_id")
  // And by another platform's agents.
  await job.getByLabel("Can be called over A2A").check()
  await expect(job.getByRole("button", { name: "Save job" })).toBeDisabled() // no client named
  const calls = job.getByLabel("calls", { exact: true })
  await calls.getByLabel("ordering-platform").check() // scopes.json, a2aClients
  await calls.getByRole("button", { name: "Add call field" }).click()
  await calls.getByLabel("call field 1 name").fill("sku")
  await job.getByLabel("runs at work at once").fill("none")
  await expect(job.getByRole("button", { name: "Save job" })).toBeDisabled() // not a number
  await job.getByLabel("runs at work at once").fill("2")
  await job.getByRole("button", { name: "Save job" }).click()
  await expect(job).toContainText("the hour must be from 0 to 23") // checked before Temporal sees it
  await job.getByLabel("cron line").fill("0 9 * * 1-5")
  await job.getByRole("button", { name: "Save job" }).click()
  await expect(page.getByLabel("job daily-stock")).toContainText("not admitted")
  await expect(page.getByLabel("job daily-stock")).toContainText("cron 0 9 * * 1-5 (Europe/Rome)")
  await expect(page.getByLabel("job daily-stock")).toContainText(
    "Stripe webhook checkout.session.completed at /hooks/daily-stock"
  )
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  const card = page.getByLabel("job daily-stock")
  await expect(card).toContainText("Say which items are out of stock.")
  await expect(card).toContainText("stock.listItems")
  await expect(card).toContainText("called by the agents ordering-platform with sku (string)")
  await expect(card).toContainText("question: What is out of stock?")
  await expect(card).toContainText("2 runs at work, the others wait their turn")
  await expect(card).toContainText(/Test: the answer holds\s*answer: I-1/)
  await card.getByRole("button", { name: "Admit to catalog" }).click()
  await card.getByRole("button", { name: /Save/ }).click()
  await expect(card).toContainText("agent stock-helper is not registered")
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Carol (tenant admin)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  await card.getByRole("button", { name: "Delete job" }).click()
  await card.getByRole("button", { name: "Click again to delete this job" }).click()
  await expect(card).toHaveCount(0)
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await made.getByRole("button", { name: "Delete" }).click()
  await made.getByRole("button", { name: "Click again to delete this agent" }).click()
  await expect(made).toHaveCount(0)
})

test("a tenant admin changes an agent and tries it: the trial stops before its first change", async ({ page, request }) => {
  const api = "http://localhost:8787"
  const ingest = { "x-ingest-token": "dev-ingest" }
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "New agent" }).click()
  const form = page.getByLabel("new agent", { exact: true })
  await form.getByLabel("Id", { exact: true }).fill("stock-trial")
  await form.getByLabel("Name", { exact: true }).fill("Stock trial")
  await form.getByLabel("Instructions").fill("Say which items are out of stock.")
  await form.getByRole("checkbox", { name: /stock\.listItems/ }).check() // the API made in the test above
  await form.getByLabel("Model provider").selectOption("ollama")
  await form.getByLabel("Model", { exact: true }).fill("stand-in")
  await form.getByRole("button", { name: "Save agent" }).click()
  const card = page.getByLabel("agent stock-trial")
  await expect(card.getByRole("button", { name: "Try" })).toBeDisabled() // no worker has it yet

  // Changed in place: the id stays, and saving makes a new version.
  const before = (await card.textContent())?.match(/version ([0-9a-f]{12})/)?.[1]
  await card.getByRole("button", { name: "Edit" }).click()
  const editing = page.getByLabel("edit agent stock-trial")
  await expect(editing.getByLabel("Id", { exact: true })).toBeDisabled()
  await editing.getByLabel("Instructions").fill("Say which items are out of stock, shelf by shelf.")
  await editing.getByRole("button", { name: "Save changes" }).click()
  await expect(card).toContainText("shelf by shelf")
  await expect(card).toContainText("changed by carol")
  await expect(card).not.toContainText(`version ${before}`)

  // What the generic worker does once it has picked the new version up.
  const { token } = await (await request.post(`${api}/auth/dev-login`, { data: { userId: "carol" } })).json()
  const views = await (await request.get(`${api}/api/definitions`, { headers: { authorization: `Bearer ${token}` } }))
    .json()
  const version = views.agents.find((a: { id: string }) => a.id === "stock-trial").version
  const registered = await request.post(`${api}/internal/agents`, {
    headers: ingest,
    data: {
      tenant: "acme",
      id: "stock-trial",
      name: "Stock trial",
      description: "",
      riskTier: "standard",
      specHash: version,
      source: "console",
      tools: [{
        name: "stock.listItems",
        description: "List items",
        sideEffect: "read",
        classification: "internal",
        capability: "stock.read"
      }],
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    }
  })
  expect(registered.status()).toBe(200)
  await expect(card).toContainText("served by the worker")

  await card.getByRole("button", { name: "Try" }).click()
  const trying = page.getByLabel("try stock-trial")
  await trying.getByLabel("try input 1 value").fill("What is out?")
  const started = page.waitForResponse((r) => r.url().endsWith("/api/agents/stock-trial/try"))
  await trying.getByRole("button", { name: "Start trial" }).click()
  const { runId } = await (await started).json()
  expect(runId).toMatch(/^trial-stock-trial-/)

  // The run, as the worker reports it once the trial reached a write.
  const at = new Date().toISOString()
  const report = async (path: string, data: unknown) =>
    expect((await request.post(`${api}/internal/${path}`, { headers: ingest, data })).status()).toBe(200)
  await report("events", {
    id: `${runId}:w`,
    runId,
    ts: at,
    attempt: 1,
    step: 1,
    kind: "would_write",
    tool: "stock.orderItem",
    args: { item: "I-1" }
  })
  await report("runs", {
    id: runId,
    tenant: "acme",
    agentId: "stock-trial",
    requester: "carol",
    status: "succeeded",
    outcome: "would_write",
    startedAt: at,
    summary: {},
    trial: true
  })
  // Starting the trial opened its run.
  await expect(page.getByRole("heading", { name: runId })).toBeVisible()
  await expect(page.getByRole("heading", { name: runId })).toContainText("trial")
  await expect(page.getByText("A trial: it reads for real")).toBeVisible()
  await expect(page.getByText("Would call stock.orderItem: not called, this is a trial")).toBeVisible()

  // Kept as a test: it checks what the trial would have sent, and answers from the trial's recording.
  await page.getByRole("button", { name: "Keep as a test" }).click()
  const keeping = page.getByLabel("keep as a test")
  await expect(keeping.getByLabel("expected item")).toHaveValue("I-1")
  await keeping.getByLabel("test id").fill("orders-what-is-out")
  await keeping.getByRole("button", { name: "Keep test" }).click()
  await expect(page.getByText("Kept as test orders-what-is-out of stock-trial")).toBeVisible()

  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await card.getByRole("button", { name: "Tests" }).click()
  const tests = page.getByLabel("tests of stock-trial")
  const kept = tests.getByLabel("test orders-what-is-out")
  await expect(kept).toContainText("not run yet")
  await expect(kept).toContainText("what it would send to stock.orderItem: item is I-1")
  await tests.getByRole("button", { name: "Run all (3 times each)" }).click()
  await expect(tests.getByText("Started 3 test runs.")).toBeVisible()
  await expect(kept).toContainText("3 running")

  await card.getByRole("button", { name: "Delete" }).click()
  await card.getByRole("button", { name: "Click again to delete this agent" }).click()
  await expect(card).toHaveCount(0)

  // The three were started together, at one moment to the millisecond, and each has its row.
  await page.getByRole("link", { name: "Runs", exact: true }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible()
  await expect(page.locator("a.row-link[title^=\"replay-\"]")).toHaveCount(3)
})

test("chat: whoever started a chat sees it beside its run and answers the agent's question", async ({ page, request }) => {
  const api = "http://localhost:8787"
  const headers = { "x-ingest-token": "dev-ingest" }
  const runId = "run-chat-answer"
  const at = (s: number) => new Date(Date.now() - 60_000 + s * 1000).toISOString()
  const report = async (path: string, data: unknown) =>
    expect((await request.post(`${api}/internal/${path}`, { headers, data })).status()).toBe(200)
  // What a worker reports of a chat that waits for its person.
  await report("runs", {
    id: runId,
    tenant: "acme",
    agentId: "travel",
    requester: "bob",
    status: "waiting_input",
    startedAt: at(0),
    summary: {}
  })
  await report("events", {
    id: `${runId}:in`,
    runId,
    ts: at(0),
    attempt: 1,
    kind: "input",
    agentId: "travel",
    requester: "bob",
    input: { message: "A trip to **Rome**, as on https://example.com/rome." }
  })
  await report("events", {
    id: `${runId}:m1`,
    runId,
    ts: at(1),
    attempt: 1,
    step: 1,
    kind: "message",
    from: "agent",
    text: "Which dates suit you?",
    waitMs: 1_800_000
  })
  await signIn(page, "Bob (operator)")
  await page.goto(`/#/chat/${runId}`)
  await expect(page.getByText("Which dates suit you?")).toBeVisible()
  // Addresses become links and bold stays bold; nothing else of the text becomes markup.
  await expect(page.getByRole("link", { name: "https://example.com/rome" })).toBeVisible()
  await expect(page.locator(".transcript strong", { hasText: "Rome" })).toBeVisible()
  await expect(page.getByRole("heading", { name: runId })).toBeVisible() // the run's record, beside the chat
  const until = page.getByText(/^If you do not answer in the next 2\d min, the chat ends\.$/)
  await expect(until).toBeVisible()

  // Laid out as the person likes: panels hidden and shown, the chat alone, the divider dragged.
  const layout = page.getByRole("group", { name: "Layout" })
  const press = (name: string) => layout.getByRole("button", { name, exact: true }).click()
  const nav = page.getByRole("navigation")
  const record = page.getByRole("heading", { name: runId })
  const chat = page.locator(".chat")
  const divider = page.getByRole("separator", { name: "Width of the chat" })
  const width = async () => (await chat.boundingBox())!.width
  await expect(layout.getByRole("button", { name: "Restore layout" })).toBeDisabled()
  const first = await width()
  await press("Maximise chat")
  await expect(nav).toBeHidden()
  await expect(record).toBeHidden()
  await expect(divider).toBeHidden()
  expect(await width()).toBeGreaterThan(first * 2)
  await press("Maximise chat") // back to what was there
  await expect(nav).toBeVisible()
  await expect(record).toBeVisible()
  await press("Maximise run")
  await expect(nav).toBeHidden()
  await expect(chat).toBeHidden()
  await expect(record).toBeVisible()
  await press("Maximise chat") // from one to the other
  await expect(record).toBeHidden()
  await expect(chat).toBeVisible()
  await press("Maximise chat")
  await expect(nav).toBeVisible()
  await press("Chat")
  await expect(chat).toBeHidden()
  await press("Run") // never neither of them
  await expect(record).toBeHidden()
  await expect(chat).toBeVisible()
  await press("Run")
  await press("Menu")
  await expect(nav).toBeHidden()

  const at0 = (await divider.boundingBox())!
  const narrow = await width()
  await page.mouse.move(at0.x + 5, at0.y + 100)
  await page.mouse.down()
  await page.mouse.move(at0.x + 105, at0.y + 100)
  await page.mouse.move(at0.x + 155, at0.y + 300)
  await page.mouse.up()
  await expect.poll(async () => Math.abs(await width() - narrow - 150)).toBeLessThan(4)
  const dragged = await width()
  await page.mouse.move(at0.x - 200, at0.y + 100) // let go: it stays
  expect(await width()).toBe(dragged)
  await divider.press("ArrowLeft")
  await expect.poll(width).toBeLessThan(dragged)
  await page.reload() // kept in this browser
  await expect(record).toBeVisible()
  await expect(nav).toBeHidden()
  expect(await width()).toBeGreaterThan(narrow)
  await press("Restore layout")
  await expect(nav).toBeVisible()
  await expect.poll(width).toBe(first)

  // The menu too, whose width holds on every page.
  const edge = page.getByRole("separator", { name: "Width of the menu" })
  const menu = async () => (await page.locator(".sidebar").boundingBox())!.width
  const menuAtFirst = await menu()
  const account = page.locator(".account")
  const height = async () => (await account.boundingBox())!.height
  const accountAtFirst = await height()
  const edgeAt = (await edge.boundingBox())!
  await page.mouse.move(edgeAt.x + 3, 300)
  await page.mouse.down()
  await page.mouse.move(edgeAt.x + 43, 300)
  await page.mouse.move(edgeAt.x + 83, 320)
  await page.mouse.up()
  await expect.poll(async () => Math.abs(await menu() - menuAtFirst - 80)).toBeLessThan(3)
  await edge.press("ArrowRight")
  await expect.poll(async () => Math.abs(await menu() - menuAtFirst - 96)).toBeLessThan(3)
  await page.getByRole("link", { name: "Runs", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Runs", level: 1 })).toBeVisible()
  await page.reload()
  await expect.poll(async () => Math.abs(await menu() - menuAtFirst - 96)).toBeLessThan(3)
  await edge.dblclick()
  await expect.poll(menu).toBe(menuAtFirst)
  await edge.press("ArrowRight")

  // Its sections fold one by one; a folded one still shows the page one is on.
  const section = (name: string) => nav.getByRole("button", { name, exact: true })
  const entry = (name: string) => nav.getByRole("link", { name, exact: true })
  await section("Work").click()
  await section("Connect").click()
  await expect(section("Work")).toHaveAttribute("aria-expanded", "false")
  await expect(entry("Runs")).toBeVisible() // this page
  await expect(entry("Chat")).toBeHidden()
  await expect(entry("Catalog")).toBeHidden()
  await expect(entry("Jobs")).toBeVisible()
  await page.reload()
  await expect(entry("Jobs")).toBeVisible()
  await expect(entry("Catalog")).toBeHidden()
  await section("Connect").click()
  await expect(entry("Catalog")).toBeVisible()
  // The account below them is a panel of its own: its line is dragged up and down.
  const line = page.getByRole("separator", { name: "Height of the account" })
  const highAtFirst = await height()
  const lineAt = (await line.boundingBox())!
  await page.mouse.move(lineAt.x + 20, lineAt.y + 5)
  await page.mouse.down()
  await page.mouse.move(lineAt.x + 20, lineAt.y - 45)
  await page.mouse.move(lineAt.x + 60, lineAt.y - 95)
  await page.mouse.up()
  await expect.poll(async () => Math.abs(await height() - highAtFirst - 100)).toBeLessThan(3)
  await line.press("ArrowDown")
  await expect.poll(async () => Math.abs(await height() - highAtFirst - 84)).toBeLessThan(3)
  await page.reload()
  await expect.poll(async () => Math.abs(await height() - highAtFirst - 84)).toBeLessThan(3)
  await line.dblclick()
  await expect.poll(height).toBe(highAtFirst)
  await line.press("ArrowUp")
  // Folded, it still says who is signed in.
  const who = page.getByRole("button", { name: "Bob (operator) · acme" })
  await who.click()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeHidden()
  await page.reload()
  await expect(who).toHaveAttribute("aria-expanded", "false")
  await expect(page.getByRole("button", { name: "Sign out" })).toBeHidden()
  await expect(line).toBeHidden()
  expect(await height()).toBeLessThan(highAtFirst)
  await page.goto(`/#/chat/${runId}`)
  await press("Restore layout")
  await expect.poll(menu).toBe(menuAtFirst)
  await expect(entry("Runs")).toBeVisible()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
  await expect.poll(height).toBe(accountAtFirst)
  await expect(layout.getByRole("button", { name: "Restore layout" })).toBeDisabled()
  const box = page.getByLabel("Your message")
  await box.fill("Next week")
  await page.getByRole("button", { name: "Send" }).click()
  // Answered: nothing more can be said to that question, and nothing is waited for.
  await expect(box).toBeDisabled()
  await expect(until).toHaveCount(0)
  await expect(box).toHaveValue("")
  await page.getByRole("link", { name: "← Chats" }).click()
  await expect(page.getByRole("heading", { name: "Chat" })).toBeVisible()
})

test("skills: a tenant admin writes one, an agent reads it, and a manager sees what it says", async ({ page, request }) => {
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Skills" }).click()
  await expect(page.getByLabel("skill refunds", { exact: true })).toContainText("from git")
  await page.getByRole("button", { name: "New skill" }).click()
  const form = page.getByLabel("new skill", { exact: true })
  await form.getByLabel("Id").fill("desk-tone")
  await form.getByLabel("When to read it").fill("Writing to a customer")
  await expect(form.getByLabel("Instructions")).toHaveValue(/What never to do/) // a text to start from
  await expect(form.getByRole("button", { name: "Save skill" })).toBeDisabled() // not yet written
  await form.getByLabel("Instructions").fill("")
  await expect(form.getByRole("button", { name: "Save skill" })).toBeDisabled()
  await form.getByLabel("Instructions").fill("Sign as the support desk.")
  await form.getByRole("button", { name: "Save skill" }).click()
  const skill = page.getByLabel("skill desk-tone", { exact: true })
  await expect(skill).toContainText("made here")
  await expect(skill).toContainText("No agent reads it")
  await skill.getByRole("button", { name: "Edit" }).click()
  const editor = page.getByLabel("edit skill desk-tone")
  await editor.getByLabel("Instructions").fill("Sign with your own name.")
  await editor.getByRole("button", { name: "Save changes" }).click()
  await expect(skill).toContainText("changed by carol")

  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "New agent" }).click()
  const agent = page.getByLabel("new agent", { exact: true })
  await agent.getByLabel("Id", { exact: true }).fill("signer")
  await agent.getByLabel("Name", { exact: true }).fill("Signer")
  await agent.getByLabel("Instructions").fill("Draft a reply.")
  await agent.getByRole("checkbox", { name: /desk-tone/ }).check()
  await agent.getByLabel("Model provider").selectOption("ollama")
  await agent.getByLabel("Model", { exact: true }).fill("stand-in")
  await agent.getByRole("button", { name: "Save agent" }).click()
  const made = page.getByLabel("agent signer")
  await expect(made).toContainText(/Skills\s*desk-tone/)

  await nav.getByRole("link", { name: "Skills" }).click()
  await expect(skill).toContainText("Read by signer")
  await skill.getByRole("button", { name: "Delete" }).click()
  await skill.getByRole("button", { name: "Click again to delete this skill" }).click()
  await expect(skill).toContainText("take it out of the agent first")

  await nav.getByRole("link", { name: "Jobs" }).click()
  await page.getByRole("button", { name: "New job" }).click()
  const job = page.getByLabel("new job", { exact: true })
  await job.getByLabel("Id", { exact: true }).fill("sign-reply")
  await job.getByLabel("Name", { exact: true }).fill("Sign a reply")
  await job.getByLabel("Agent").selectOption("signer")
  await job.getByLabel("input 1 value").fill("Reply to Ada.")
  await job.getByRole("button", { name: "Save job" }).click()
  await expect(page.getByLabel("job sign-reply")).toContainText("not admitted")
  await page.getByRole("button", { name: "Sign out" }).click()

  // What a worker that serves the agent reports: what an admission is of.
  const api = "http://localhost:8787"
  const ingest = { "x-ingest-token": "dev-ingest" }
  const login = await request.post(`${api}/auth/dev-login`, { data: { userId: "carol" } })
  const { token } = await login.json() as { token: string }
  const view = await request.get(`${api}/api/definitions`, { headers: { authorization: `Bearer ${token}` } })
  const { agents, skills } = await view.json() as {
    agents: Array<{ id: string; version: string }>
    skills: Array<{ id: string; version: string }>
  }
  const registered = await request.post(`${api}/internal/agents`, {
    headers: ingest,
    data: {
      tenant: "acme",
      id: "signer",
      name: "Signer",
      description: "",
      riskTier: "standard",
      tools: [],
      skills: ["desk-tone"],
      specHash: agents.find((a) => a.id === "signer")!.version,
      source: "console",
      integrations: { "skill:desk-tone": skills.find((s) => s.id === "desk-tone")!.version },
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    }
  })
  expect(registered.ok()).toBe(true)

  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  const card = page.getByLabel("job sign-reply")
  await expect(card).toContainText("Skills, followed as instructions")
  await card.getByText("What the agent does").click() // the facts open on a click
  await card.getByText("Writing to a customer").click()
  await expect(card).toContainText("Sign with your own name.")
  await card.getByRole("button", { name: "Admit to catalog" }).click()
  await card.getByRole("button", { name: /Save/ }).click()
  await expect(card).toContainText("admitted by mia")
  await page.getByRole("button", { name: "Sign out" }).click()

  // Changed after admission: the manager is shown both texts.
  await signIn(page, "Carol (tenant admin)")
  await nav.getByRole("link", { name: "Skills" }).click()
  await skill.getByRole("button", { name: "Edit" }).click()
  await editor.getByLabel("Instructions").fill("Sign as the team.")
  await editor.getByRole("button", { name: "Save changes" }).click()
  await expect(skill).toContainText("Sign as the team.")
  await page.getByRole("button", { name: "Sign out" }).click()
  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  await expect(card).toContainText("changed since admitted")
  await expect(card.getByLabel("skill desk-tone")).toContainText("changed")
  await card.getByText("What the agent does").click()
  await card.getByText("What was admitted").click()
  await expect(card).toContainText("Sign with your own name.")
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Carol (tenant admin)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  await card.getByRole("button", { name: "Delete job" }).click()
  await card.getByRole("button", { name: "Click again to delete this job" }).click()
  await expect(card).toHaveCount(0)
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await made.getByRole("button", { name: "Delete" }).click()
  await made.getByRole("button", { name: "Click again to delete this agent" }).click()
  await expect(made).toHaveCount(0)
  await nav.getByRole("link", { name: "Skills" }).click()
  await skill.getByRole("button", { name: "Delete" }).click()
  await skill.getByRole("button", { name: "Click again to delete this skill" }).click()
  await expect(skill).toHaveCount(0)
})

test("remote agents: a tenant admin adds one by hand when its card cannot be read, and an agent asks it", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Remote agents" }).click()
  await expect(page.getByRole("heading", { level: 1, name: "Remote agents" })).toBeVisible()
  await expect(page.getByLabel("remote agent pnpm-docs", { exact: true })).toContainText("from git")
  await page.getByRole("button", { name: "New remote agent" }).click()
  const form = page.getByLabel("new remote agent", { exact: true })
  const address = form.getByLabel("Address of its agent card")
  const read = form.getByRole("button", { name: "Read the card" })
  const save = form.getByRole("button", { name: "Save remote agent" })
  await expect(read).toBeDisabled()
  // A made-up host: no worker runs here, and nothing is asked of anyone.
  const card = "https://api.parcels.example/.well-known/agent-card.json"
  await address.fill(card)
  await form.getByLabel("Token it is asked with").selectOption("api-acme-parcels") // scopes.json, apiKeys
  await read.click()
  const unanswered = form.getByText("No worker of your organization took this up within 40 seconds.")
  await expect(unanswered).toBeVisible()
  // At another address that answer is not shown, and the token may not go there.
  await address.fill("https://agents.example/card.json")
  await expect(unanswered).toHaveCount(0)
  await expect(form.getByRole("alert")).toContainText("may not be sent to agents.example")
  await expect(read).toBeDisabled()
  await address.fill(card)
  await expect(unanswered).toBeVisible()
  // By hand.
  await form.getByLabel("Skill, typed by hand").fill("track-parcel")
  await form.getByLabel("Id", { exact: true }).fill("parcel-tracker")
  await form.getByLabel("What your agents are told it does").fill("Says where a parcel is. Send its number.")
  await expect(save).toBeDisabled() // nothing said yet of what may be sent
  await form.getByLabel("What may be sent to it").selectOption("internal")
  await form.getByLabel("A task may take at most").fill("2")
  await form.getByLabel("Counted in").selectOption("hours")
  await expect(form).toContainText("leaves this platform for api.parcels.example")
  await page.setViewportSize({ width: 390, height: 800 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.setViewportSize({ width: 1280, height: 720 })
  await save.click()
  await expect(page.getByRole("status").filter({ hasText: "Next: name it in an agent" })).toBeVisible()
  const made = page.getByLabel("remote agent parcel-tracker", { exact: true })
  await expect(made).toContainText("made here")
  await expect(made).toContainText("On api.parcels.example, asked for the skill track-parcel")
  await expect(made).toContainText("No agent asks it")
  await made.getByText("How it is asked").click()
  await expect(made).toContainText("2 hours")

  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await page.getByRole("button", { name: "New agent" }).click()
  const agent = page.getByLabel("new agent", { exact: true })
  await agent.getByLabel("Id", { exact: true }).fill("parcel-desk")
  await agent.getByLabel("Name", { exact: true }).fill("Parcel desk")
  await agent.getByLabel("Instructions").fill("Say where a parcel is.")
  await agent.getByRole("group", { name: "Remote agents" }).getByRole("checkbox", { name: /parcel-tracker/ }).check()
  await agent.getByLabel("Model provider").selectOption("ollama")
  await agent.getByLabel("Model", { exact: true }).fill("stand-in")
  await agent.getByRole("button", { name: "Save agent" }).click()
  const desk = page.getByLabel("agent parcel-desk")
  await expect(desk).toContainText("asks 1 remote agent")

  // While an agent names it, it stays.
  await nav.getByRole("link", { name: "Remote agents" }).click()
  await expect(made).toContainText("Asked by parcel-desk")
  await made.getByRole("button", { name: "Delete" }).click()
  await made.getByRole("button", { name: "Click again to delete this remote agent" }).click()
  await expect(made.getByRole("alert")).toBeVisible()
  await made.getByRole("button", { name: "Edit" }).click()
  const editor = page.getByLabel("edit remote agent parcel-tracker")
  await expect(editor.getByLabel("Id", { exact: true })).toBeDisabled()
  await expect(editor.getByLabel("Skill, typed by hand")).toHaveValue("track-parcel")
  await expect(editor.getByLabel("A task may take at most")).toHaveValue("2")
  await editor.getByLabel("What your agents are told it does").fill("Says where a parcel is, by its number.")
  await editor.getByRole("button", { name: "Save changes" }).click()
  await expect(made).toContainText("Says where a parcel is, by its number.")
  await expect(made).toContainText("changed by carol")

  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await desk.getByRole("button", { name: "Delete" }).click()
  await desk.getByRole("button", { name: "Click again to delete this agent" }).click()
  await expect(desk).toHaveCount(0)
  await nav.getByRole("link", { name: "Remote agents" }).click()
  await made.getByRole("button", { name: "Delete" }).click()
  await made.getByRole("button", { name: "Click again to delete this remote agent" }).click()
  await expect(made).toHaveCount(0)
})

test("the theme follows the system until the person chooses, and the choice is kept", async ({ page }) => {
  const background = () => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor)
  await page.emulateMedia({ colorScheme: "dark" })
  await page.goto("/")
  const picker = page.getByLabel("Theme")
  await expect(picker).toHaveValue("system")
  expect(await background()).toBe("rgb(17, 21, 27)")
  await picker.selectOption("light")
  await expect.poll(background).toBe("rgb(246, 247, 249)")
  await page.reload()
  await expect(picker).toHaveValue("light")
  expect(await background()).toBe("rgb(246, 247, 249)")
  // The same choice, in the header once signed in.
  await signIn(page, "Carol (tenant admin)")
  await expect(picker).toHaveValue("light")
  await picker.selectOption("system")
  await expect.poll(background).toBe("rgb(17, 21, 27)")
})

test("a theme chosen in one tab reaches the others", async ({ context, page }) => {
  await page.goto("/")
  const other = await context.newPage()
  await other.goto("/")
  await expect(other.getByLabel("Theme")).toHaveValue("system")
  await page.getByLabel("Theme").selectOption("dark")
  await expect(other.getByLabel("Theme")).toHaveValue("dark")
  await expect(other.locator("html")).toHaveAttribute("data-theme", "dark")
})

test("jobs and APIs: a search narrows the list and a part of a card opens on a click", async ({ page }) => {
  await signIn(page, "Mia (manager)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Jobs" }).click()
  const card = page.getByLabel("job refund-check")
  await expect(page.getByRole("group", { name: "Pages of jobs" })).toContainText(/\d+ jobs?/)
  // Closed, a part says what is inside; opened, it shows it.
  const when = card.getByText("When it runs")
  await expect(card.getByText("Trigger", { exact: true })).toBeHidden()
  await when.click()
  await expect(card.getByText("Trigger", { exact: true })).toBeVisible()
  await page.getByLabel("Find a job").fill("no such job anywhere")
  await expect(page.getByText("No job matches.")).toBeVisible()
  await expect(card).toHaveCount(0)
  await page.getByLabel("Find a job").fill("refund")
  await expect(page.getByLabel("job refund-check")).toBeVisible()
  // Links between pages: a job to its agent, and a link that arrives with the search already typed.
  await card.getByRole("link", { name: "refund-agent" }).click()
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible()
  await page.goto("/#/jobs?find=refund-agent")
  await expect(page.getByLabel("Find a job")).toHaveValue("refund-agent")
  await expect(page.getByLabel("job refund-check")).toBeVisible()
})

const packFolder = fileURLToPath(new URL("./packs/shelf-desk", import.meta.url))
/**
 * The test pack as a file, about something else than shelves, so that it is another pack with parts of its own.
 * `changed`: what a later version of it says instead.
 */
const packZip = async (one: string, many: string, changed: Readonly<Record<string, string>> = {}): Promise<Buffer> => {
  const other = (text: string) =>
    Object.entries({ ...changed, shelves: many, shelf: one, Shelf: one[0]!.toUpperCase() + one.slice(1) })
      .reduce((t, [from, to]) => t.replaceAll(from, to), text)
  const files = readdirSync(packFolder, { recursive: true, encoding: "utf8" })
    .filter((f) => statSync(join(packFolder, f)).isFile())
  const chunks: Buffer[] = []
  for await (
    const chunk of createZipArchive(
      await Promise.all(
        files.map((f) => ZipEntry.create(other(f), Buffer.from(other(readFileSync(join(packFolder, f), "utf8")))))
      )
    )
  ) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

test("packs: a tenant admin previews and installs one, its parts are locked, and detaching frees them", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Packs" }).click()
  const available = page.getByLabel("pack shelf-desk", { exact: true })
  await expect(available).toContainText("reviewed in git")
  await expect(available).toContainText("1 API, 1 skill, 1 agent, 1 job")
  await available.getByRole("button", { name: "Preview and install" }).click()
  const form = page.getByLabel("install shelf-desk")
  const install = form.getByRole("button", { name: "Install" })
  const preview = form.getByRole("button", { name: "Preview" })

  // Everything in the way is said, with who can take it away.
  await preview.click()
  const inTheWay = form.getByLabel("in the way")
  await expect(inTheWay).toContainText("Change the setting above.")
  await expect(install).toBeDisabled()
  const address = form.getByLabel("Address of the shelves API")
  await address.fill("https://elsewhere.example/v1")
  await expect(form.getByLabel("preview")).toHaveCount(0) // a changed setting drops the preview
  await preview.click()
  await expect(inTheWay).toContainText("may not be sent to elsewhere.example")
  await expect(inTheWay).toContainText("Whoever runs the platform solves this, in git.")
  await expect(inTheWay).toContainText("\"apiKeys\": {\"api-acme-parcels\":[\"elsewhere.example\"]}")
  await expect(install).toBeDisabled()

  await address.fill("https://api.parcels.example/v1")
  await form.getByLabel("When to look: repeat").selectOption("every")
  await form.getByLabel("When to look: every").fill("1d")
  await form.getByLabel("Empty for this many days").fill("four")
  await preview.click()
  await expect(inTheWay).toBeVisible() // not a number, and never taken for another
  await form.getByLabel("Empty for this many days").fill("4")
  await preview.click()
  await expect(form.getByLabel("preview")).toContainText("Job acme-empty-shelves")
  await expect(inTheWay).toHaveCount(0)
  await form.getByText("What its agents are told").click()
  await expect(form).toContainText("A shelf with one item left is not empty.")
  // The live update that the pack is there comes before the answer: the install is still heard to its end.
  await page.route("**/api/packs/shelf-desk/install", async (route) => {
    const response = await route.fetch()
    await expect(page.getByLabel("installed pack shelf-desk")).toBeVisible()
    await route.fulfill({ response })
  })
  await install.click()

  const installed = page.getByLabel("installed pack shelf-desk")
  await expect(page.getByRole("status").filter({ hasText: "Installed Shelf desk." })).toBeVisible()
  await expect(installed.getByLabel("still to do")).toContainText("a manager admits acme-empty-shelves before it runs")
  await installed.getByText("Settings", { exact: true }).click()
  await expect(installed).toContainText("When to look: every 1d")
  await expect(installed).toContainText("Empty for this many days: 4")
  await expect(form).toHaveCount(0)
  await expect(available.getByRole("button", { name: "Preview and install" })).toHaveCount(0)

  // Each part says which pack it is of, and has no way to be changed here.
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  const agent = page.getByLabel("agent shelf-reader")
  await expect(agent).toContainText("Part of the pack Shelf desk")
  await expect(agent.getByRole("button", { name: "Edit" })).toHaveCount(0)
  await expect(agent.getByRole("button", { name: "Delete" })).toHaveCount(0)
  await nav.getByRole("link", { name: "Skills" }).click()
  const skill = page.getByLabel("skill shelf-rules", { exact: true })
  await expect(skill).toContainText("Part of the pack Shelf desk")
  await expect(skill.getByRole("button", { name: "Edit" })).toHaveCount(0)
  await nav.getByRole("link", { name: "APIs" }).click()
  const api = page.getByLabel("integration shelves")
  await expect(api).toContainText("Part of the pack Shelf desk")
  await expect(api.getByRole("button", { name: "Delete" })).toHaveCount(0)
  await page.getByRole("button", { name: "Sign out" }).click()

  // The manager is led from the pack to the job that waits for an admission, and may not install or detach.
  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Packs" }).click()
  await expect(installed.getByRole("button", { name: "Detach" })).toHaveCount(0)
  await expect(page.getByLabel("Pack file")).toHaveCount(0)
  await installed.getByRole("link", { name: "Open the job" }).click()
  await expect(page.getByLabel("Find a job")).toHaveValue("acme-empty-shelves")
  const job = page.getByLabel("job acme-empty-shelves")
  await expect(job).toContainText("Part of the pack Shelf desk")
  await expect(job).toContainText("not admitted")
  await expect(job.getByRole("button", { name: "Edit" })).toHaveCount(0)
  await page.getByRole("button", { name: "Sign out" }).click()

  // Detached, its parts are ordinary ones: an agent can be changed again.
  await signIn(page, "Carol (tenant admin)")
  await nav.getByRole("link", { name: "Packs" }).click()
  await installed.getByRole("button", { name: "Detach" }).click()
  await installed.getByRole("button", { name: "Click again to detach this pack" }).click()
  await expect(installed).toHaveCount(0)
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await expect(agent).not.toContainText("Part of the pack")
  await expect(agent.getByRole("button", { name: "Edit" })).toBeVisible()
  // Its ids are taken now, by what was detached.
  await nav.getByRole("link", { name: "Packs" }).click()
  await available.getByRole("button", { name: "Preview and install" }).click()
  await address.fill("https://api.parcels.example/v1")
  await preview.click()
  await expect(inTheWay).toContainText("an agent with this id already exists")
  await expect(install).toBeDisabled()
})

test("packs: one from a file is only this tenant's, and says that nobody reviewed it in git", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Packs" }).click()
  const file = page.getByLabel("Pack file")
  await file.setInputFiles({ name: "notes.zip", mimeType: "application/zip", buffer: Buffer.from("not a zip") })
  await expect(page.getByRole("alert")).toBeVisible()
  await file.setInputFiles({
    name: "crate-desk.zip",
    mimeType: "application/zip",
    buffer: await packZip("crate", "crates")
  })
  await expect(page.getByRole("status").filter({ hasText: "Uploaded crate-desk." })).toBeVisible()
  await expect(page.getByRole("alert")).toHaveCount(0)
  const available = page.getByLabel("pack crate-desk", { exact: true })
  await expect(available).toContainText("from a file: not reviewed in git, uploaded by carol")

  await available.getByRole("button", { name: "Preview and install" }).click()
  const form = page.getByLabel("install crate-desk")
  await expect(form).toContainText("nobody reviewed it in git")
  await form.getByLabel("Address of the crates API").fill("https://api.parcels.example/v1")
  await form.getByRole("button", { name: "Preview" }).click()
  await form.getByRole("button", { name: "Install" }).click()
  const installed = page.getByLabel("installed pack crate-desk")
  await expect(installed).toContainText("not reviewed in git")
  // The file can go: what is installed stays.
  await available.getByRole("button", { name: "Remove file" }).click()
  await available.getByRole("button", { name: "Click again to remove this file" }).click()
  await expect(available).toHaveCount(0)
  await expect(installed).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  const job = page.getByLabel("job acme-empty-crates")
  await expect(job).toContainText("which came from a file and was not reviewed in git")
  await page.getByRole("button", { name: "Sign out" }).click()

  await signIn(page, "Zed (other tenant)")
  await nav.getByRole("link", { name: "Packs" }).click()
  await expect(page.getByLabel("pack shelf-desk", { exact: true })).toBeVisible()
  await expect(page.getByText("crate-desk")).toHaveCount(0)
})

test("packs: a newer file upgrades one, its settings can change, and it is taken away whole", async ({ page, request }) => {
  const api = "http://localhost:8787"
  const { token } = await (await request.post(`${api}/auth/dev-login`, { data: { userId: "carol" } })).json()
  const headers = { authorization: `Bearer ${token}` }
  const upload = async (buffer: Buffer) => {
    await page.getByLabel("Pack file").setInputFiles({ name: "bin-desk.zip", mimeType: "application/zip", buffer })
    await expect(page.getByRole("status").filter({ hasText: "Uploaded bin-desk." })).toBeVisible()
  }
  await signIn(page, "Carol (tenant admin)")
  const nav = page.getByRole("navigation")
  await nav.getByRole("link", { name: "Packs" }).click()
  await upload(await packZip("bin", "bins"))
  const available = page.getByLabel("pack bin-desk", { exact: true })
  await available.getByRole("button", { name: "Preview and install" }).click()
  const first = page.getByLabel("install bin-desk")
  await first.getByLabel("Address of the bins API").fill("https://api.parcels.example/v1")
  await first.getByRole("button", { name: "Preview" }).click()
  await first.getByRole("button", { name: "Install" }).click()
  await expect(page.getByRole("status").filter({ hasText: "Installed Bin desk." })).toBeVisible()
  await page.getByRole("button", { name: "Sign out" }).click()

  // What the generic worker does once it has the agent, so that the manager can admit the job.
  const { installed: installs } = await (await request.get(`${api}/api/packs`, { headers })).json() as {
    installed: Array<{ packId: string; parts: Array<{ kind: string; id: string; version: string }> }>
  }
  const { parts } = installs.find((i) => i.packId === "bin-desk")!
  const version = (kind: string) => parts.find((p) => p.kind === kind)!.version
  const registered = await request.post(`${api}/internal/agents`, {
    headers: { "x-ingest-token": "dev-ingest" },
    data: {
      tenant: "acme",
      id: "bin-reader",
      name: "Bin reader",
      description: "",
      riskTier: "standard",
      tools: [{
        name: "bins.listEmpty",
        description: "List the empty bins",
        sideEffect: "read",
        classification: "internal",
        capability: "bins.read"
      }],
      skills: ["bin-rules"],
      specHash: version("agent"),
      source: "console",
      integrations: { bins: version("integration"), "skill:bin-rules": version("skill") },
      limits: { maxSteps: 6, approvalTimeoutMs: 3_600_000 }
    }
  })
  expect(registered.ok()).toBe(true)
  await signIn(page, "Mia (manager)")
  await nav.getByRole("link", { name: "Jobs" }).click()
  const job = page.getByLabel("job acme-empty-bins")
  await job.getByRole("button", { name: "Admit to catalog" }).click()
  await job.getByRole("button", { name: /Save/ }).click()
  await expect(job).toContainText("admitted by mia")
  await page.getByRole("button", { name: "Sign out" }).click()

  // The newer file: the pack that is installed says so, and an upgrade starts from the settings chosen before.
  await signIn(page, "Carol (tenant admin)")
  await nav.getByRole("link", { name: "Packs" }).click()
  const installed = page.getByLabel("installed pack bin-desk")
  await expect(installed).toContainText("Nothing is left to do")
  await expect(installed.getByRole("button", { name: "Upgrade" })).toHaveCount(0)
  await upload(await packZip("bin", "bins", { "1.0.0": "1.1.0", "one item left": "two items left" }))
  await expect(installed).toContainText("Version 1.1.0 is from a file: not reviewed in git.")
  await installed.getByRole("button", { name: "Upgrade" }).click()
  const form = page.getByLabel("change bin-desk")
  await expect(form).toContainText("Upgrade Bin desk from version 1.0.0 to 1.1.0")
  await expect(form.getByLabel("Address of the bins API")).toHaveValue("https://api.parcels.example/v1")
  const preview = form.getByRole("button", { name: "Preview" })
  await preview.click()
  await expect(form.getByLabel("preview")).toContainText("1 changed, 3 as it is")
  await expect(form.getByLabel("preview")).toContainText("Skill bin-rules changes")
  await expect(form.getByLabel("what it interrupts")).toContainText(
    "acme-empty-bins leaves the catalog until a manager admits it again"
  )
  await form.getByText("What its agents are told").click()
  await expect(form).toContainText("A bin with two items left is not empty.")
  await form.getByText("What it is told now").click()
  await expect(form).toContainText("A bin with one item left is not empty.")
  await expect(form).not.toContainText("Say which bins have been empty") // the agent is told what it was told before
  // The live update that the pack is another comes before the answer: it is still said to be an upgrade.
  await page.route("**/api/packs/bin-desk/install", async (route) => {
    const response = await route.fetch()
    await expect(installed).toContainText("bin-desk · version 1.1.0")
    await route.fulfill({ response })
  })
  await form.getByRole("button", { name: "Upgrade" }).click()
  await expect(page.getByRole("status").filter({ hasText: "Upgraded Bin desk to version 1.1.0." })).toBeVisible()
  await expect(form).toHaveCount(0)
  await expect(installed.getByLabel("still to do")).toContainText("a manager admits acme-empty-bins before it runs")

  // Other settings for the same pack.
  await installed.getByRole("button", { name: "Change settings" }).click()
  await preview.click()
  await expect(form.getByLabel("in the way")).toContainText("this pack is installed, with these settings")
  await expect(form.getByRole("button", { name: "Save settings" })).toBeDisabled()
  await form.getByLabel("Empty for this many days").fill("6")
  await preview.click()
  await expect(form.getByLabel("preview")).toContainText("Job acme-empty-bins changes")
  await form.getByRole("button", { name: "Save settings" }).click()
  await expect(page.getByRole("status").filter({ hasText: "Saved the settings of Bin desk." })).toBeVisible()
  await installed.getByText("Settings", { exact: true }).click()
  await expect(installed).toContainText("Empty for this many days: 6")

  // It is not taken away under something that uses it.
  const spec = {
    id: "bin-counter",
    name: "Bin counter",
    description: "",
    riskTier: "standard",
    instructions: "Count the empty bins.",
    tools: ["bins.listEmpty"],
    output: { answer: { type: "string", description: "How many" } },
    limits: { maxSteps: 4, approvalTimeoutMs: 3_600_000 },
    model: { provider: "ollama", id: "stand-in" }
  }
  const made = await request.post(`${api}/api/definitions/agents`, { headers, data: spec })
  expect(made.ok(), await made.text()).toBe(true)
  // Its file goes while its form is open: there is no form then, and the pack can still be detached or removed.
  await installed.getByRole("button", { name: "Change settings" }).click()
  await expect(form).toBeVisible()
  await expect(installed.getByRole("button", { name: "Detach" })).toHaveCount(0)
  await available.getByRole("button", { name: "Remove file" }).click()
  await available.getByRole("button", { name: "Click again to remove this file" }).click()
  await expect(available).toHaveCount(0)
  await expect(form).toHaveCount(0)
  await expect(installed.getByRole("button", { name: "Detach" })).toBeVisible()
  await expect(installed.getByRole("button", { name: "Change settings" })).toHaveCount(0)
  const removal = page.getByLabel("remove bin-desk")
  await installed.getByRole("button", { name: "Remove" }).click()
  await expect(removal.getByLabel("in the way")).toContainText("bin-counter would no longer work")
  await expect(removal.getByRole("button", { name: "Remove pack" })).toHaveCount(0)
  await removal.getByRole("button", { name: "Keep it" }).click()
  await expect(removal).toHaveCount(0)
  expect((await request.delete(`${api}/api/definitions/agents/bin-counter`, { headers })).ok()).toBe(true)
  await installed.getByRole("button", { name: "Remove" }).click()
  await expect(removal).toContainText("Agent bin-reader is taken away, with the tests kept of it")
  await removal.getByRole("button", { name: "Remove pack" }).click()
  await removal.getByRole("button", { name: "Click again to remove this pack" }).click()
  await expect(installed).toHaveCount(0)
  await nav.getByRole("link", { name: "Agents", exact: true }).click()
  await expect(page.getByRole("heading", { name: "Agents" })).toBeVisible()
  await expect(page.getByLabel("agent bin-reader")).toHaveCount(0)
})
