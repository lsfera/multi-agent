import { defineConfig } from "vitest/config";

// PGlite (Postgres compiled to WebAssembly) takes a few seconds to start on a busy CI runner, and every contract test starts one.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } });
