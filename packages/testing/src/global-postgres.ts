import type { TestProject } from "vitest/node"
import { startPostgres } from "./index"

// One real Postgres for the whole run of a package's tests. A test takes a database of its own from it (`openStore` in
// control-api's `testing`), so what one test writes is not seen by the next.
declare module "vitest" {
  export interface ProvidedContext {
    postgresUrl: string
  }
}

export default async function setup(project: TestProject) {
  const postgres = await startPostgres()
  project.provide("postgresUrl", postgres.url("postgres"))
  return async () => {
    await postgres.stop()
  }
}
