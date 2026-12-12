import { expect, test, type Page } from "@playwright/test";

async function signIn(page: Page, displayName: string) {
  await page.goto("/");
  await page.getByRole("button", { name: displayName }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

test("sign-in lists the demo accounts and shows only the tabs the roles allow", async ({ page }) => {
  await signIn(page, "Alice (approver)");
  const nav = page.getByRole("navigation");
  await expect(nav.getByRole("button", { name: "Approvals" })).toBeVisible();
  await expect(nav.getByRole("button", { name: "Runs" })).toHaveCount(0);
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: /Sign in/ })).toBeVisible();
});

test("separation of duties: a requester cannot approve their own request", async ({ page }) => {
  await signIn(page, "Dave (approver and operator, also a requester)");
  await expect(page.getByText("payments.refund").first()).toBeVisible();
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText(/cannot approve your own request/)).toBeVisible();
});

test("approver approves a pending request and it moves to history", async ({ page }) => {
  await signIn(page, "Alice (approver)");
  await expect(page.getByText("order-123")).toBeVisible();
  await page.getByPlaceholder("Reason (optional)").fill("checked with customer");
  await page.getByRole("button", { name: "Approve" }).click();
  await expect(page.getByText("Nothing is waiting.")).toBeVisible();
  const row = page.getByRole("row", { name: /run-1/ });
  await expect(row).toContainText("approved");
  await expect(row).toContainText("checked with customer");
});

test("operator inspects a run and kills it with two clicks", async ({ page }) => {
  await signIn(page, "Bob (operator)");
  await page.getByRole("row", { name: /run-1/ }).click();
  await expect(page.getByText("approval.requested")).toBeVisible();
  const kill = page.getByRole("button", { name: "Kill run" });
  await kill.click();
  await expect(page.getByRole("button", { name: "Click again to kill this run" })).toBeVisible();
  await page.getByRole("button", { name: "Click again to kill this run" }).click();
  await expect(page.getByText("Kill requested.")).toBeVisible();
});

test("tenant admin changes separation of duties and sees the agent registry", async ({ page }) => {
  await signIn(page, "Carol (tenant admin)");
  await page.getByRole("navigation").getByRole("button", { name: "Tenant settings" }).click();
  await expect(page.getByRole("heading", { name: "Tenant settings" })).toBeVisible();
  await expect(page.getByText("Refund agent")).toBeVisible();
  await expect(page.getByText("payments.refund").first()).toBeVisible();
  const box = page.getByRole("checkbox");
  await expect(box).toBeChecked();
  await box.uncheck();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  await box.check();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
});

test("operator sees a job, starts it by hand, and pauses and resumes its schedule", async ({ page }) => {
  await signIn(page, "Bob (operator)");
  await page.getByRole("button", { name: "Jobs" }).click();
  const card = page.getByLabel("job refund-check");
  await expect(card).toContainText("Nightly refund check");
  await expect(card).toContainText("cron 0 2 * * * (Europe/Rome)");
  await card.getByRole("button", { name: "Run now" }).click();
  await expect(card.getByText(/Started run-refund-check-/)).toBeVisible();
  await card.getByRole("button", { name: "Pause schedule" }).click();
  await expect(card.getByText("Paused.")).toBeVisible();
  await expect(card.getByRole("button", { name: "Resume schedule" })).toBeVisible();
  await card.getByRole("button", { name: "Resume schedule" }).click();
  await expect(card.getByRole("button", { name: "Pause schedule" })).toBeVisible();
});

test("approvers do not get the Jobs tab", async ({ page }) => {
  await signIn(page, "Alice (approver)");
  await expect(page.getByRole("navigation").getByRole("button", { name: "Jobs" })).toHaveCount(0);
});

test("another tenant sees none of acme's data", async ({ page }) => {
  await signIn(page, "Zed (other tenant)");
  await page.getByRole("button", { name: "Runs" }).click();
  await expect(page.getByText("No runs yet.")).toBeVisible();
});

test("live updates: a new approval appears without waiting for the poll", async ({ page, request }) => {
  await signIn(page, "Alice (approver)");
  await expect(page.getByText("Nothing is waiting.")).toBeVisible();
  // The safety-net poll is 30 s, so seeing this inside 5 s means the server-sent event did it.
  const res = await request.post("http://localhost:8787/internal/approvals", {
    headers: { "x-ingest-token": "dev-ingest" },
    data: { id: "appr-live", runId: "run-live", tenant: "acme", requester: "erin", amount: 20, status: "pending", tool: "payments.refund", summary: { orderId: "order-live", amount: 20 } },
  });
  expect(res.status()).toBe(200);
  await expect(page.getByText("order-live")).toBeVisible({ timeout: 5000 });
});
