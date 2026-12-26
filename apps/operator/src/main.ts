import { AccessError, makeNamespace, removeNamespace } from "@agent-platform/temporal-access"
import { Cause, Effect, Exit } from "effect"
import { isIP } from "node:net"
import { join, resolve } from "node:path"
import { namespaceOf, poolsOf, prepare, tenantsOf } from "./prepare"

// What release.sh runs in the operator image, on a copy of the installation's folder (docs/hosts.md).

const USAGE = `operator, for an installation with its own Postgres and Temporal
  prepare <folder>       make what is missing in it: passwords, certificates, keys, credentials, settings. With CONTROL_HOSTS
                         and SHARED_ADDRESS for several control hosts, else for one machine
  namespaces <folder>    make each tenant's namespace, on the server TEMPORAL_ADDRESS names
  pools <folder>         say each tenant's pool of worker machines, a line for each: its pool and its name
  forget <folder> <tenant>   delete the namespace of a tenant that is not in the folder any more, with all its runs`

const RETENTION_DAYS = 30
const say = (line: string) => Effect.sync(() => console.log(line))

/** What release.sh says of the control hosts: none for one machine that runs everything. */
const clusters = Effect.suspend(() => {
  const hosts = (process.env.CONTROL_HOSTS ?? "").split(/\s+/).filter((h) => h !== "")
  if (hosts.length === 0) return Effect.succeed(undefined)
  const shared = process.env.SHARED_ADDRESS ?? ""
  const wrong = [...hosts, shared].find((a) => isIP(a) === 0)
  return wrong === undefined
    ? Effect.succeed({ hosts, shared })
    : Effect.fail(
      new AccessError({ reason: `HOST_ADDRESS and SHARED_ADDRESS are IP addresses, and "${wrong}" is none` })
    )
})

const run = Effect.gen(function*() {
  const [command, where, ...rest] = process.argv.slice(2)
  const [tenant] = rest
  const known = command === "forget"
    ? tenant !== undefined && rest.length === 1
    : ["prepare", "namespaces", "pools"].includes(command ?? "") && rest.length === 0
  if (where === undefined || !known) return yield* Effect.fail(new AccessError({ reason: USAGE }))
  const folder = resolve(where)
  if (tenant !== undefined) {
    if ((yield* tenantsOf(folder)).has(tenant)) {
      return yield* Effect.fail(
        new AccessError({ reason: `platform/scopes.json names ${tenant}: take it out there, and release, first` })
      )
    }
    const namespace = yield* namespaceOf(tenant)
    const there = yield* removeNamespace(join(folder, "keys"), namespace)
    return yield* say(there ? `deleted ${namespace} in Temporal, with every run in it` : `Temporal has no ${namespace}`)
  }
  if (command === "pools") {
    for (const [name, pool] of yield* poolsOf(folder)) yield* say(`${pool} ${name}`)
    return
  }
  if (command === "prepare") return yield* say(yield* prepare(folder, yield* clusters))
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
