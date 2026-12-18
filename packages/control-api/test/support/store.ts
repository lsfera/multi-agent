import { Effect } from "effect"
import { afterAll, inject } from "vitest"
import { seedDemoInto } from "../../src"
import { openStore } from "../../src/testing"

// The real Postgres of the run (global-postgres), as a test uses it: a database of its own, migrated, and closed when
// the file ends.
declare module "vitest" {
  export interface ProvidedContext {
    postgresUrl: string
  }
}

const open: Array<() => Promise<unknown>> = []
afterAll(() => Promise.all(open.map((close) => close())))

export async function freshStore(options: { sample?: boolean | number; poolSize?: number } = {}) {
  const opened = await openStore(inject("postgresUrl"), options.poolSize)
  open.push(opened.close)
  if (options.sample !== undefined && options.sample !== false) {
    await Effect.runPromise(
      seedDemoInto(opened.store, options.sample === true ? Date.now() : options.sample)
    )
  }
  return opened
}
