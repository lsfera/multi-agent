import { expect, test } from "@playwright/test"

// Real browser flow against the fake provider: redirect, PKCE code exchange, nonce check, API verification, group mapping.

test("sign in through OpenID Connect, then see the views the groups allow", async ({ page }) => {
  await page.goto("/")
  await expect(page.getByText("Sign in (dev only)")).toHaveCount(0)
  await page.getByRole("button", { name: /Sign in with your organization account/ }).click()
  await expect(page.getByRole("heading", { name: "Fake identity provider" })).toBeVisible()
  await page.getByRole("link", { name: "Log in as alice" }).click()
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
  await page.getByRole("link", { name: "Log in as nogroups" }).click()
  await expect(page.getByRole("button", { name: /Sign in with your organization account/ })).toBeVisible()
  await expect(page.getByRole("button", { name: "Sign out" })).toHaveCount(0)
})

test("the dev login route does not exist in OIDC mode", async ({ request }) => {
  const res = await request.post("http://localhost:8787/auth/dev-login", { data: { userId: "alice" } })
  expect(res.status()).toBe(404)
})
