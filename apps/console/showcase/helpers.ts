import { expect, type Page, type TestInfo } from "@playwright/test"
import { mkdirSync } from "node:fs"
import { fileURLToPath } from "node:url"

// Helpers for the showcase recordings (playwright.showcase.config.ts): a person at the console, a real model behind it.

export const videosDir = fileURLToPath(new URL("./videos", import.meta.url))

/** A caption along the bottom of the page, so a viewer who joins late knows what is being shown. */
export async function caption(page: Page, text: string) {
  await page.evaluate((t) => {
    let bar = document.getElementById("showcase-caption")
    if (!bar) {
      bar = document.createElement("div")
      bar.id = "showcase-caption"
      bar.setAttribute("aria-hidden", "true")
      Object.assign(bar.style, {
        position: "fixed",
        left: "0",
        right: "0",
        bottom: "0",
        padding: "10px 24px",
        background: "rgba(17,24,39,0.92)",
        color: "#fff",
        font: "600 18px system-ui, sans-serif",
        zIndex: "2147483647",
        pointerEvents: "none"
      })
      document.body.appendChild(bar)
    }
    bar.textContent = t
  }, text)
}

export const pause = (page: Page, ms = 1500) => page.waitForTimeout(ms)

export async function signIn(page: Page, displayName: string, base?: string) {
  await page.goto(base ?? "/")
  await page.getByRole("button", { name: displayName }).click()
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
}

export async function signOut(page: Page) {
  await page.getByRole("button", { name: "Sign out" }).click()
  await expect(page.getByRole("heading", { name: /Sign in/ })).toBeVisible()
}

export const openTab = (page: Page, tab: string) =>
  page.getByRole("navigation").getByRole("link", { name: tab }).click()

/** Runs a job from its card and lands on the run's page. */
export async function runJob(page: Page, jobId: string) {
  await openTab(page, "Jobs")
  const card = page.getByLabel(`job ${jobId}`, { exact: true })
  await card.scrollIntoViewIfNeeded()
  await pause(page, 1200)
  await card.getByRole("button", { name: "Run now" }).click()
  await expect(page).toHaveURL(/#\/runs\//)
}

/** Waits for the run to end, in the time a real model needs, and says how it ended. */
export async function untilEnded(page: Page, minutes = 12) {
  const heading = page.getByRole("heading", {
    name: /^\S+ (succeeded|failed|escalated|denied|killed|timed_out|parked)/
  })
  await expect(heading).toBeVisible({ timeout: minutes * 60_000 })
  return (await heading.innerText()).split(" ").pop()!
}

/** Shows a finished run: the result, then the team, then the record. */
export async function tour(page: Page) {
  for (const heading of ["Result", "Team", "Timeline", "Event history"]) {
    const target = page.getByText(heading, { exact: true }).first()
    if (await target.count()) {
      await target.scrollIntoViewIfNeeded()
      await pause(page, 2500)
    }
  }
}

/** Opens each member run listed under Team, shows it, and comes back. */
export async function visitMembers(page: Page, limit = 3) {
  const links = page.getByRole("link", { name: /\.\d+\.\d+$/ })
  const n = Math.min(await links.count(), limit)
  const hrefs: string[] = []
  for (let i = 0; i < n; i++) hrefs.push((await links.nth(i).getAttribute("href"))!)
  for (const href of hrefs) {
    await page.goto(`/${href}`)
    await pause(page, 3000)
  }
}

/** Where this test's video goes: one file per test, named for it. */
export async function keepVideo(page: Page, info: TestInfo, name: string) {
  mkdirSync(videosDir, { recursive: true })
  await page.context().close()
  await page.video()?.saveAs(`${videosDir}/${name}.webm`)
  void info
}
