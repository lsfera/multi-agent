import { defineConfig } from "@playwright/test"
import { fileURLToPath } from "node:url"

const tenantsDir = fileURLToPath(new URL("./e2e/tenants", import.meta.url))
const packsDir = fileURLToPath(new URL("./e2e/packs", import.meta.url))
// The repository's own catalog ships only a hosted server, with nothing to install; the catalog test grants the test entry (packages/testing/catalog).
const directoryFile = fileURLToPath(new URL("../../deploy/compose/dev-directory.json", import.meta.url))
const catalogDir = fileURLToPath(new URL("../../packages/testing/catalog", import.meta.url))

// Browser e2e: real control API (in-memory store with its sample data, dev auth, recording controller) + Vite dev server.
// The demo data is mutated by the tests, so they run serially in one worker, in file order.
// PW_CHROMIUM_PATH points at a preinstalled Chromium; CI uses `playwright install chromium` instead.
// E2E_MODE=oidc runs the sign-in flow against Dex, a real OpenID Connect provider (in Docker), instead of dev login.
const oidc = process.env.E2E_MODE === "oidc"
const chromiumPath = process.env.PW_CHROMIUM_PATH

export default defineConfig({
  testDir: "./e2e",
  testMatch: oidc ? "**/*.oidc.e2e.ts" : "**/console.e2e.ts",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:5173",
    trace: "off",
    launchOptions: chromiumPath ? { executablePath: chromiumPath, args: ["--no-sandbox"] } : {}
  },
  webServer: [
    ...(oidc
      ? [{
        command: "bash e2e/dex-server.sh",
        url: "http://localhost:5556/dex/.well-known/openid-configuration",
        // A Dex already answering on this address is used as it is: it must be this suite's (e2e/dex.yaml), not the
        // Compose stand-in's, which lacks the account the test needs.
        timeout: 120_000,
        reuseExistingServer: !process.env.CI
      }]
      : []),
    {
      command: "pnpm --filter @agent-platform/control-api dev",
      url: "http://localhost:8787/auth/config",
      reuseExistingServer: !process.env.CI,
      env: oidc
        ? {
          PORT: "8787",
          TEMPORAL_ADDRESS: "",
          DATABASE_URL: "",
          TENANTS_DIR: tenantsDir,
          PACKS_DIR: packsDir,
          CATALOG_DIR: catalogDir,
          OIDC_ISSUER: "http://localhost:5556/dex",
          OIDC_CLIENT_ID: "console",
          OIDC_USER_CLAIM: "name",
          // Dex's accounts carry no groups: tenant and roles come from the same directory the Compose stand-in uses.
          OIDC_DIRECTORY_FILE: directoryFile,
          // With OIDC the API refuses to start unless both are set, non-empty and not the dev defaults. Throwaway values: nothing else talks to this API.
          INGEST_TOKENS: "acme=e2e-ingest-token",
          INSTALLER_TOKEN: "e2e-installer-token",
          SAMPLE_DATA: "on"
        }
        : {
          PORT: "8787",
          TEMPORAL_ADDRESS: "",
          DATABASE_URL: "",
          TENANTS_DIR: tenantsDir,
          PACKS_DIR: packsDir,
          CATALOG_DIR: catalogDir,
          SAMPLE_DATA: "on"
        }
    },
    { command: "pnpm dev --strictPort", url: "http://localhost:5173", reuseExistingServer: !process.env.CI }
  ]
})
