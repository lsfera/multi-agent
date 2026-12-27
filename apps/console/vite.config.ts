import { defineConfig } from "vite"

// In dev the console proxies /api and /auth to the control API (CONSOLE_API_URL when it is not on :8787, as for the
// second platform of a demo).
const api = process.env.CONSOLE_API_URL ?? "http://localhost:8787"
// The user manual beside it: `pnpm --filter @agent-platform/manual dev`, which `pnpm demo` starts too.
const manual = process.env.CONSOLE_MANUAL_URL ?? "http://127.0.0.1:5175"

export default defineConfig({
  // IPv4 loopback: "localhost" resolves to ::1 in the devcontainer, which port forwarding cannot reach.
  server: {
    // The devcontainer sets CONSOLE_HOST to every address, for the port it publishes to the host.
    host: process.env.CONSOLE_HOST ?? "127.0.0.1",
    port: 5173,
    proxy: { "/api": api, "/auth": api, "/manual": manual }
  }
})
