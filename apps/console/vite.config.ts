import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

// In dev the console proxies /api and /auth to the control API.
export default defineConfig({
  plugins: [react()],
  // IPv4 loopback: "localhost" resolves to ::1 in the devcontainer, which port forwarding cannot reach.
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": "http://localhost:8787", "/auth": "http://localhost:8787" }
  }
})
