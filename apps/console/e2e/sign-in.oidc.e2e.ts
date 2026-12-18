import { expect, type Page, test } from "@playwright/test"

/** Dex's own login page: every account of the e2e provider has the password "password". */
const logIn = async (page: Page, user: string) => {
  const domain = user === "nobody" ? "nowhere.test" : "acme.test"
  await page.getByLabel("Email Address").fill(`${user}@${domain}`)
  await page.getByLabel("Password").fill("password")
  await page.getByRole("button", { name: "Login" }).click()
}

// Real browser flow against Dex (e2e/dex.yaml): redirect, its login page, PKCE code exchange, nonce check, API verification, directory mapping.

test("sign in through OpenID Connect, then see the views the groups allow", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByText("Sign in (dev only)")).toHaveCount(0)
  await page.getByRole("button", { name: /Sign in with your organization account/ }).click()
  await logIn(page, "alice")
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible()
  // The code and state are gone from the address; the router keeps its page after `#`.
  await expect(page).toHaveURL(/^http:\/\/localhost:5173\/(#\/)?$/)
  await expect(page.getByText("alice · acme")).toBeVisible()
  await expect(page.getByRole("navigation").getByRole("link", { name: "Approvals" })).toBeVisible()
  await expect(page.getByRole("navigation").getByRole("link", { name: "Tenant settings" })).toHaveCount(0)
  await expect(page.getByText("order-123")).toBeVisible() // an authorized API call works with the ID token
  await page.reload()
  await expect(page.getByText("alice · acme")).toBeVisible() // the session survives a reload
})

test("a user with no tenant group is refused by the API", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: /Sign in with your organization account/ }).click()
  await logIn(page, "nobody") // a real account that the directory does not map
  await expect(page.getByRole("button", { name: /Sign in with your organization account/ })).toBeVisible()
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0)
})

test("the dev login route does not exist in OIDC mode", async ({ request }) => {
  const res = await request.post("http://localhost:8787/auth/dev-login", { data: { userId: "alice" } })
  expect(res.status()).toBe(404)
})
