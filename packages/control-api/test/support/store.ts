import { Effect } from "effect"
import { afterAll, afterEach, beforeEach, inject } from "vitest"
import { seedDemoInto } from "../../src"
import { openStore } from "../../src/testing"

// The real Postgres of the run (global-postgres), as a test uses it: a database of its own, migrated. It is closed when
// the test that opened it ends, or with the file when it was opened outside one (a `beforeAll`): the server has a limited
// number of connections, and the files of a run hold theirs side by side.
declare module "vitest" {
  export interface ProvidedContext {
    postgresUrl: string
  }
}

const open: Array<() => Promise<unknown>> = []
const closeFrom = (first: number) => Promise.all(open.splice(first).map((close) => close()))
// These are the file's first hooks, so what a test's own hooks open counts as the test's, and they still have it.
let kept = 0
beforeEach(() => void (kept = open.length))
afterEach(async () => void (await closeFrom(kept)))
afterAll(async () => void (await closeFrom(0)))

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
