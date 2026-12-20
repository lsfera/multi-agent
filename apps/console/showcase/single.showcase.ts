import { expect, test } from "@playwright/test"
import { caption, keepVideo, openTab, pause, runJob, signIn, signOut, tour, untilEnded } from "./helpers"

// `pnpm demo holidays` (use case 04) or `pnpm demo travel` (use case 05), one at a time: SHOWCASE_DEMO says which.

const DAVE = "Dave (approver and operator, also a requester)"
const ALICE = "Alice (approver)"
const demo = process.env.SHOWCASE_DEMO

test("04-holidays", async ({ page }, info) => {
  test.skip(demo !== "holidays")
  await signIn(page, "Bob (operator)")
  await caption(page, "A job over a real public API: Italy's public holidays, second half of 2027")
  await pause(page, 3000)
  await runJob(page, "holidays-italy")
  await caption(page, "The agent calls the holidays API through an integration the console saved")
  expect(await untilEnded(page)).toBe("succeeded")
  await caption(page, "The result is compared with what the job expects: six holidays, these dates")
  await tour(page)
  await keepVideo(page, info, "04-holidays")
})

test("05-travel-chat", async ({ page }, info) => {
  test.skip(demo !== "travel")
  await signIn(page, DAVE)
  await openTab(page, "Chat")
  await caption(page, "A chat that plans a trip over a made-up API, with one write: an invoice")
  await pause(page, 2500)
  const box = page.getByLabel("chat travel-chat").getByLabel("Your first message")
  await box.click()
  await box.pressSequentially(
    "Ana is going to the Yarra Jazz Week in Melbourne. Find her the cheapest economy flight from Rome to Melbourne on the day it starts, and invoice her for it.",
    { delay: 35 }
  )
  await pause(page, 1200)
  await page.getByLabel("chat travel-chat").getByRole("button", { name: "Start chat" }).click()
  await expect(page).toHaveURL(/#\/chat\/run-/)
  await caption(page, "The agent reads events and flights, then asks to invoice. A person approves the write")
  // The agent shows the cheapest flight and asks whether to go ahead; the requester says yes.
  const say = page.getByLabel("Your message")
  await expect(say).toBeEnabled({ timeout: 8 * 60_000 })
  await pause(page, 3500)
  await say.pressSequentially("Yes, go ahead and invoice her.", { delay: 40 })
  await pause(page, 1000)
  await page.getByRole("button", { name: "Send" }).click()
  await pause(page, 4000)
  await signOut(page)
  await signIn(page, ALICE)
  await openTab(page, "Approvals")
  const approve = page.getByRole("button", { name: "Approve" }).first()
  await approve.waitFor({ state: "visible", timeout: 10 * 60_000 })
  await caption(page, "Alice, not the requester, reads the invoice and decides")
  await pause(page, 4000)
  await page.getByPlaceholder("Reason (optional)").first().fill("price matches the cheapest flight")
  await approve.click()
  await pause(page, 2500)
  await signOut(page)
  await signIn(page, DAVE)
  await openTab(page, "Runs")
  await page.getByRole("row", { name: /travel-chat/ }).first().click()
  await caption(page, "The invoice was made once, under the approved amount")
  await pause(page, 8000)
  await tour(page)
  await keepVideo(page, info, "05-travel-chat")
})
