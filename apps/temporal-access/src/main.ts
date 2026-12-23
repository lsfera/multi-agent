import { configProvider } from "@agent-platform/arc-config"
import { connectionTo, isNamespacePerTenant, temporalAccess, tenantNamespace } from "@agent-platform/arc-runtime"
import { Connection } from "@temporalio/client"
import { Cause, Config, Effect, Exit, Option, Redacted, Schema } from "effect"
import { resolve } from "node:path"
import { parseArgs } from "node:util"
import { AccessError, keyIds, newKey, retireKey, signCredential, writeWhole } from "./keys"

// Sets up who may call a Temporal server of the operator's own (docs/temporal-access.md). It is run by hand, by whoever
// holds the signing keys: neither the control API nor a worker ever does.

const USAGE = `temporal-access, for a Temporal server of your own that checks its callers (docs/temporal-access.md)
  key new                make a signing key: credentials are signed with it from now on
  key list               the keys the server takes, the one that signs last
  key retire <id>        have the server refuse everything this key signed
  namespace <tenant>     make the tenant's namespace [--retention-days 30]
  token <tenant>         a credential for the tenant's worker [--days 90] [--out <file>]
  token --api            the control API's, for every tenant of scopes.json

The keys are in --keys <folder>, or TEMPORAL_KEYS. The rest is read as the control API reads it: TEMPORAL_NAMESPACE
(with {tenant}), SCOPES_FILE, and for "namespace" TEMPORAL_ADDRESS and TEMPORAL_TLS_CA.`

/** pnpm runs this in the package's folder; INIT_CWD is where the command was typed. */
const pathOf = (path: string) => resolve(process.env.INIT_CWD ?? process.cwd(), path)
/** To stderr: stdout is for a credential alone, so that it can be piped to where it is kept. */
const say = (line: string) => Effect.sync(() => console.error(line))
const refuse = (reason: string) => Effect.fail(new AccessError({ reason }))

const settings = Effect.try({
  try: () =>
    parseArgs({
      allowPositionals: true,
      options: {
        keys: { type: "string" },
        api: { type: "boolean", default: false },
        out: { type: "string" },
        days: { type: "string", default: "90" },
        "retention-days": { type: "string", default: "30" }
      }
    }),
  catch: (cause) => new AccessError({ reason: cause instanceof Error ? cause.message : String(cause) })
})

const wholeDays = (name: string, value: string, most: number) => {
  const days = Number(value)
  return Number.isInteger(days) && days >= 1 && days <= most
    ? Effect.succeed(days)
    : refuse(`--${name} is a whole number from 1 to ${most}, not "${value}"`)
}

const Tenants = Schema.fromJsonString(Schema.Struct({ tenants: Schema.Record(Schema.String, Schema.Unknown) }))

/** The namespace of each tenant of `scopes.json`, by tenant: a name mistyped here must not become a namespace. */
const namespaces = Effect.gen(function*() {
  const pattern = yield* Config.String("TEMPORAL_NAMESPACE").pipe(Config.withDefault("default"))
  if (!isNamespacePerTenant(pattern)) {
    return yield* refuse(
      "TEMPORAL_NAMESPACE must have {tenant} in it: tenants that share a namespace cannot be kept apart"
    )
  }
  const file = yield* Config.String("SCOPES_FILE").pipe(
    Config.withDefault(new URL("../../../config/scopes.json", import.meta.url).pathname)
  )
  const documents = yield* configProvider({ documents: { "scopes.json": pathOf(file) }, folders: {} })
  const text = yield* documents.read("scopes.json")
  if (Option.isNone(text)) return yield* refuse(`no scopes.json at ${file}`)
  const { tenants } = yield* Schema.decodeUnknownEffect(Tenants)(text.value).pipe(
    Effect.mapError(() => new AccessError({ reason: "scopes.json has no tenants" }))
  )
  return yield* Effect.try({
    try: () => new Map(Object.keys(tenants).map((t) => [t, tenantNamespace(pattern, t)] as const)),
    catch: (cause) => new AccessError({ reason: cause instanceof Error ? cause.message : String(cause) })
  })
})
const namespaceOf = (tenant: string) =>
  Effect.flatMap(namespaces, (all) => {
    const namespace = all.get(tenant)
    return namespace === undefined
      ? refuse(`no tenant "${tenant}" in scopes.json, which has ${[...all.keys()].join(", ")}`)
      : Effect.succeed(namespace)
  })

/** gRPC's codes. */
const ALREADY_EXISTS = 6
const REFUSED: readonly unknown[] = [7, 16] // PERMISSION_DENIED, UNAUTHENTICATED

/** Makes a namespace, as the server's administrator for the few seconds it takes. False when it is there already. */
const makeNamespace = (keys: string, namespace: string, retentionDays: number) =>
  Effect.scoped(Effect.gen(function*() {
    const admin = signCredential(keys, {
      subject: "temporal-access",
      permissions: ["temporal-system:admin"],
      seconds: 300
    })
    const access = yield* temporalAccess(Effect.map(admin, ({ token }) => Option.some(Redacted.make(token))))
    const made = yield* connectionTo(access)
    const connection = yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => Connection.connect(made),
        catch: (cause) => new AccessError({ reason: whyNot(made.address, cause) })
      }),
      (c) => Effect.promise(() => c.close().catch(() => {}))
    )
    return yield* Effect.tryPromise({
      try: () =>
        connection.workflowService.registerNamespace({
          namespace,
          workflowExecutionRetentionPeriod: { seconds: retentionDays * 86_400 as never }
        }).then(() => true, (e: { code?: unknown }) => {
          if (e.code === ALREADY_EXISTS) return false
          throw e
        }),
      catch: (cause) => new AccessError({ reason: `${namespace} is not made: ${whyNot(made.address, cause)}` })
    })
  }))
/** The innermost error: the client wraps the server's in words of its own. */
const innermost = (cause: unknown): unknown =>
  cause instanceof Error && cause.cause !== undefined ? innermost(cause.cause) : cause
const whyNot = (address: string, cause: unknown) => {
  const e = innermost(cause) as { code?: unknown; details?: unknown; message?: unknown }
  return REFUSED.includes(e?.code)
    ? `Temporal at ${address} refuses the signing key: give it jwks.json, which it reads again every minute`
    : `Temporal at ${address} does not answer: ${e?.details || e?.message || String(cause)}`
}

const run = Effect.gen(function*() {
  const { values, positionals: [command, what, ...rest] } = yield* settings
  const id = command === "key" ? rest[0] : what
  const folder = values.keys ?? process.env.TEMPORAL_KEYS
  if (command === undefined) return yield* say(USAGE)
  if (rest.length > (command === "key" ? 1 : 0)) return yield* refuse(USAGE)
  if (!folder) return yield* refuse("say where the signing keys are: --keys <folder>, or TEMPORAL_KEYS")
  const keys = pathOf(folder)

  if (command === "key" && what === "new") {
    const kid = yield* newKey(keys)
    return yield* say(`made ${kid}: give ${keys}/jwks.json to the server, and nobody ${kid}.pem`)
  }
  if (command === "key" && what === "list") {
    const all = yield* keyIds(keys)
    if (all.length === 0) return yield* say(`no key in ${keys}`)
    return yield* Effect.forEach(all, (kid, i) => say(i === all.length - 1 ? `${kid}  signs` : kid), { discard: true })
  }
  if (command === "key" && what === "retire" && id) {
    yield* retireKey(keys, id)
    return yield* say(`retired ${id}: give ${keys}/jwks.json to the server`)
  }
  if (command === "namespace" && id) {
    const namespace = yield* namespaceOf(id)
    const days = yield* wholeDays("retention-days", values["retention-days"], 3650)
    const isNew = yield* makeNamespace(keys, namespace, days)
    return yield* say(
      isNew ? `made ${namespace}, which keeps a run ${days} days after its end` : `${namespace} is there already`
    )
  }
  if (command === "token" && (values.api ? id === undefined : id !== undefined)) {
    const opens = id === undefined ? [...(yield* namespaces).values()] : [yield* namespaceOf(id)]
    if (opens.length === 0) return yield* refuse("scopes.json has no tenant to open a namespace of")
    if (values.out === undefined && process.stdout.isTTY) {
      return yield* refuse("a credential is not shown on a terminal: pipe it to where it is kept, or say --out <file>")
    }
    const { token, expires } = yield* signCredential(keys, {
      subject: id === undefined ? "control-api" : `worker-${id}`,
      permissions: opens.map((namespace) => `${namespace}:write`),
      seconds: (yield* wholeDays("days", values.days, 366)) * 86_400
    })
    if (values.out === undefined) yield* Effect.sync(() => process.stdout.write(`${token}\n`))
    else yield* writeWhole(pathOf(values.out), `${token}\n`, 0o600)
    return yield* say(`opens ${opens.join(", ")} until ${expires.toISOString().slice(0, 10)}`)
  }
  return yield* refuse(USAGE)
})

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  const error = Cause.squash(exit.cause)
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
