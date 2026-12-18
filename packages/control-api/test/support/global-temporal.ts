import { startTemporal } from "@agent-platform/testing"
import type { TestProject } from "vitest/node"

// One real Temporal server for the whole run of this package's tests. A test takes a namespace of its own from it
// (`freshTemporal`), so what one test starts is not seen by the next.
declare module "vitest" {
  export interface ProvidedContext {
    temporalAddress: string
  }
}

export default async function setup(project: TestProject) {
  const temporal = await startTemporal()
  project.provide("temporalAddress", temporal.address)
  return async () => {
    await temporal.stop()
  }
}
