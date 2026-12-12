import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In dev the console proxies /api and /auth to the control API.
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { "/api": "http://localhost:8787", "/auth": "http://localhost:8787" } },
});
