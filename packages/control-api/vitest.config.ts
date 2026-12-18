import { defineConfig } from "vitest/config"

// Contract tests create a database each, on a server the test file starts; a busy CI runner needs more than the default.
// One Temporal server serves the whole run (test/support/global-temporal.ts).
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 30_000,
    globalSetup: ["./test/support/global-temporal.ts", "@agent-platform/testing/global-postgres"]
  }
})
