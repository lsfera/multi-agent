import { expect, test } from "@playwright/test"
import { caption, keepVideo, openTab, pause, runJob, signIn, signOut, tour, untilEnded } from "./helpers"

// `pnpm demo supply` (use case 07): two platforms, A on :5173 and B on :5174, calling each other over A2A.
const A = "http://localhost:5173/"
const B = "http://localhost:5174/"

test("07-supply-two-platforms", async ({ page }, info) => {
  await signIn(page, "Bob (operator)", A)
  await caption(page, "Platform A: a customer orders 40 bike lights. 15 are in stock, so the stock keeper must buy 30")
  await pause(page, 4000)
  await runJob(page, "order-lights")
  const runA = page.url()
  await caption(page, "A's order desk asks A's stock keeper, which asks platform B's buyer over A2A")
  await pause(page, 12_000)
  await signIn(page, "Alice (approver)", B)
  await caption(page, "Platform B, another company's platform: its own approver decides on the purchase order")
  await openTab(page, "Approvals")
  const approve = page.getByRole("button", { name: "Approve" }).first()
  await approve.waitFor({ state: "visible", timeout: 12 * 60_000 })
  await pause(page, 5000)
  await page.getByPlaceholder("Reason (optional)").first().fill("stock is low and the supplier is on our list")
  await approve.click()
  await pause(page, 2500)
  await caption(page, "Approved on B. The order goes back across to A")
  await page.goto(runA) // Bob is still signed in on A: a session belongs to the address
  expect(await untilEnded(page)).toBe("succeeded")
  await caption(page, "Platform A's run ends with the order placed, and the record shows the call to B")
  await tour(page)
  await keepVideo(page, info, "07-supply-two-platforms")
})
