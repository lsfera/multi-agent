import { expect, type Page, test } from "@playwright/test"
import { execFile } from "node:child_process"
import { caption, keepVideo, openTab, pause, runJob, signIn, signOut, tour, untilEnded, visitMembers } from "./helpers"

// `pnpm demo revenue`: a collections desk, lead qualification on a signed webhook, a weekly digest (agents/examples/revenue).

const DAVE = "Dave (approver and operator, also a requester)"
const ALICE = "Alice (approver)"

/** Approves what waits, as it arrives, until nothing new comes for `quietMs`. Returns how many it approved. */
async function approveAsItComes(page: Page, quietMs = 4 * 60_000, first = 12 * 60_000) {
  let approved = 0
  let wait = first
  for (;;) {
    const button = page.getByRole("button", { name: "Approve" }).first()
    try {
      await button.waitFor({ state: "visible", timeout: wait })
    } catch {
      return approved
    }
    await caption(page, "Alice reads what the agent wants to do, and decides")
    await pause(page, 3500)
    await page.getByPlaceholder("Reason (optional)").first().fill("checked against the dunning rules")
    await pause(page, 1000)
    await button.click()
    approved++
    await pause(page, 2000)
    wait = quietMs
  }
}

test("09-collections-desk", async ({ page }, info) => {
  await signIn(page, DAVE)
  await caption(page, "Collections desk: a lead agent and its team chase overdue invoices")
  await pause(page, 2500)
  await runJob(page, "acme-collections")
  await caption(page, "The lead asks the analyst, then a writer and a sender per invoice. Sending needs a person")
  await pause(page, 8000)
  await signOut(page)
  await signIn(page, ALICE)
  await openTab(page, "Approvals")
  const n = await approveAsItComes(page)
  expect(n).toBeGreaterThan(0)
  await signOut(page)
  await signIn(page, DAVE)
  await openTab(page, "Runs")
  await page.getByRole("row", { name: /run-acme-collections/ }).first().click()
  await caption(page, "The run ends when its team has finished: what was sent, what was held back")
  expect(await untilEnded(page, 8)).toMatch(/succeeded|escalated|failed/)
  await tour(page)
  await visitMembers(page, 4)
  await keepVideo(page, info, "09-collections-desk")
})

test("10-lead-qualification", async ({ page }, info) => {
  await signIn(page, ALICE)
  await openTab(page, "Runs")
  await caption(page, "A CRM sends a signed webhook when a lead is created. Nobody clicks Run")
  await pause(page, 3000)
  execFile("pnpm", ["--filter", "@agent-platform/revenue-example", "send-lead", "L-501"], { cwd: "../.." })
  await caption(page, "The platform checked the signature and the rate limit, and started the agent")
  await expect(page.getByRole("row", { name: /lead-qualification/ }).first()).toBeVisible({ timeout: 120_000 })
  await pause(page, 3000)
  await openTab(page, "Approvals")
  const n = await approveAsItComes(page, 3 * 60_000, 10 * 60_000)
  expect(n).toBeGreaterThan(0)
  await openTab(page, "Runs")
  await page.getByRole("row", { name: /lead-qualification/ }).first().click()
  await caption(page, "The score follows the lead-scoring skill. The CRM write waited for a person")
  expect(await untilEnded(page, 8)).toBe("succeeded")
  await tour(page)
  await keepVideo(page, info, "10-lead-qualification")
})

test("11-weekly-digest", async ({ page }, info) => {
  await signIn(page, DAVE)
  await caption(page, "The weekly digest runs on a schedule, Mondays 08:00. Here it is started by hand")
  await openTab(page, "Jobs")
  await pause(page, 3000)
  await runJob(page, "acme-revenue-digest")
  expect(await untilEnded(page)).toBe("succeeded")
  await caption(page, "Read-only, with a structured result whose figures can be checked")
  await tour(page)
  await keepVideo(page, info, "11-weekly-digest")
})
