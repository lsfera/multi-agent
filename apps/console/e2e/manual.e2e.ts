import { expect, test } from "@playwright/test"

// The user manual beside the console (apps/manual), in a browser: the way there, its search, and its rules for scripts.

test("each page of the console leads to its chapter of the manual, where one can search", async ({ context, page }) => {
  const refused: string[] = []
  context.on("page", (p) =>
    p.on("console", (m) => {
      if (m.type() === "error") refused.push(m.text())
    }))
  await page.goto("/")
  await expect(page.getByRole("link", { name: "User manual" })).toHaveAttribute("href", /^\/manual\/signing-in/)
  await page.getByRole("button", { name: "Alice (approver)" }).click()
  const link = page.getByRole("link", { name: "User manual" })
  await expect(link).toHaveAttribute("href", "/manual/approving")
  await page.getByRole("link", { name: "Runs", exact: true }).click()
  await expect(link).toHaveAttribute("href", "/manual/reading-a-run")

  const opened = context.waitForEvent("page")
  await link.click()
  const manual = await opened
  await expect(manual.getByRole("heading", { level: 1, name: "Reading a run" })).toBeVisible()
  await expect(manual.getByRole("navigation", { name: "Chapters" }).getByRole("link", { name: "Reading a run" }))
    .toHaveAttribute("aria-current", "page")
  await expect(page.getByRole("heading", { level: 1, name: "Runs" })).toBeVisible() // the console stays where it was

  // From the keyboard alone, once the script is there: it shows the search, and a key pressed before it is lost.
  await expect(manual.getByRole("searchbox", { name: "Search the manual" })).toBeVisible()
  await manual.keyboard.press("/")
  await manual.keyboard.type("zebras")
  await expect(manual.getByText("Nothing in the manual has these words.")).toBeVisible()
  await manual.getByRole("searchbox", { name: "Search the manual" }).fill("how do I change the limit?")
  const found = manual.locator("#found").getByRole("link")
  await expect(found.first()).toContainText("Limits")
  await manual.keyboard.press("ArrowDown")
  await expect(found.first()).toBeFocused()
  await manual.keyboard.press("Enter")
  await expect(manual).toHaveURL(/\/manual\/limits$/)
  await expect(manual.getByRole("heading", { level: 1, name: "Limits" })).toBeVisible()

  // What was found goes when one turns to something else, by the Tab key or a click, and is there again on coming back.
  const results = manual.locator("#found")
  await manual.getByRole("searchbox").fill("approve")
  await expect(results).toBeVisible()
  await found.last().focus()
  await manual.keyboard.press("Tab")
  await expect(results).toBeHidden()
  await manual.getByRole("searchbox").focus()
  await expect(results).toBeVisible()
  // At its left end: what was found may cover the middle, which depends on the fonts there are.
  await manual.getByRole("heading", { level: 1 }).click({ position: { x: 5, y: 5 } })
  await expect(results).toBeHidden()

  // The console's choice of light or dark holds here too.
  await page.getByLabel("Theme").selectOption("dark")
  await manual.reload()
  await expect(manual.locator("html")).toHaveAttribute("data-theme", "dark")

  await manual.setViewportSize({ width: 390, height: 800 })
  expect(await manual.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await manual.getByRole("link", { name: "Chapters" }).click()
  await expect(manual.getByRole("link", { name: "When something does not work", exact: true })).toBeInViewport()
  const missing = await manual.goto("/manual/no/such-page")
  expect(missing!.status()).toBe(404)
  await expect(manual.getByRole("heading", { level: 1, name: "There is no such page" })).toBeVisible()
  await expect(manual.locator("header")).toHaveCSS("position", "sticky") // its style sheet is found from there too
  expect(refused.filter((t) => !t.includes("404"))).toEqual([])
})
