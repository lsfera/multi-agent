import { AccessError, makeNamespace } from "@agent-platform/temporal-access"
import { Cause, Effect, Exit } from "effect"
import { join, resolve } from "node:path"
import { prepare, tenantsOf } from "./prepare"

// What release.sh runs in the operator image, on a copy of the installation's folder (docs/hosts.md).

const USAGE = `operator, for an installation on one machine
  prepare <folder>       make what is missing in it: passwords, certificates, keys, credentials, settings
  namespaces <folder>    make each tenant's namespace, on the server TEMPORAL_ADDRESS names`

const RETENTION_DAYS = 30
const say = (line: string) => Effect.sync(() => console.log(line))

const run = Effect.gen(function*() {
  const [command, where, ...rest] = process.argv.slice(2)
  if (where === undefined || rest.length > 0 || (command !== "prepare" && command !== "namespaces")) {
    return yield* Effect.fail(new AccessError({ reason: USAGE }))
  }
  const folder = resolve(where)
  if (command === "prepare") return yield* say(yield* prepare(folder))
  for (const namespace of (yield* tenantsOf(folder)).values()) {
    if (yield* makeNamespace(join(folder, "keys"), namespace, RETENTION_DAYS)) {
      yield* say(`made ${namespace}, which keeps a run ${RETENTION_DAYS} days after its end`)
    }
  }
})

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  const error = Cause.squash(exit.cause)
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
