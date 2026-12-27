import { defineConfig } from "vitest/config"

// For a package whose tests start real services: on a busy CI runner what usually takes 2 s takes more than the 5 s
// that Vitest gives a test. A test that needs longer still says so itself.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000 } })
