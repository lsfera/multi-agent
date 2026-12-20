import { defineConfig } from "@playwright/test"

// Recordings for showing the platform: a person at the console over a demo that is already running
// (`pnpm demo <name>`, with its model). One video per test, in showcase/videos.
//   pnpm --filter @agent-platform/console showcase <file>
// With the browser in Playwright's image (see e2e/browser-server.sh), PW_TEST_CONNECT_WS_ENDPOINT is set first.
export default defineConfig({
  testDir: "./showcase",
  testMatch: "**/*.showcase.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30 * 60_000,
  reporter: "list",
  use: {
    baseURL: process.env.SHOWCASE_URL ?? "http://localhost:5173",
    viewport: { width: 1280, height: 720 },
    video: { mode: "on", size: { width: 1280, height: 720 } },
    trace: "off"
  }
})
