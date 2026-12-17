import { defineConfig } from "vite"

// In dev the console proxies /api and /auth to the control API.
export default defineConfig({
  // IPv4 loopback: "localhost" resolves to ::1 in the devcontainer, which port forwarding cannot reach.
  server: {
    // The devcontainer sets CONSOLE_HOST to every address, for the port it publishes to the host.
    host: process.env.CONSOLE_HOST ?? "127.0.0.1",
    port: 5173,
    proxy: { "/api": "http://localhost:8787", "/auth": "http://localhost:8787" }
  }
})
