import { defineConfig } from "@playwright/test";

// Browser e2e: real control API (in-memory store, dev auth, recording controller) + Vite dev server.
// The demo data is mutated by the tests, so they run serially in one worker, in file order.
// PW_CHROMIUM_PATH points at a preinstalled Chromium; CI uses `playwright install chromium` instead.
const chromiumPath = process.env.PW_CHROMIUM_PATH;

export default defineConfig({
  testDir: "./e2e",
  testMatch: "**/*.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:5173",
    trace: "off",
    launchOptions: chromiumPath ? { executablePath: chromiumPath, args: ["--no-sandbox"] } : {},
  },
  webServer: [
    {
      command: "pnpm --filter @agent-platform/control-api dev",
      url: "http://localhost:8787/auth/dev-users",
      reuseExistingServer: !process.env.CI,
      env: { PORT: "8787", TEMPORAL_ADDRESS: "" },
    },
    { command: "pnpm dev --strictPort", url: "http://localhost:5173", reuseExistingServer: !process.env.CI },
  ],
});
