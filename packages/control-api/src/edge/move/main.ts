import { secretsProvider, temporalCredential } from "@agent-platform/arc-config"
import { temporalAccess } from "@agent-platform/arc-runtime"
import { CedarLive } from "@agent-platform/cedar"
import { TenantIdSchema } from "@agent-platform/contracts"
import { Cause, Config, Effect, Exit, Option, Schema } from "effect"
import { readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { nowIso } from "../../domain/clock"
import { Unauthenticated, Unavailable } from "../../domain/errors"
import { tenantId } from "../../domain/ids"
import {
  apiLayer,
  drainTenant,
  eraseLeftTenant,
  letTenantGo,
  openTenant,
  pauseTenant,
  planMove,
  SurveySchema,
  surveyTenant,
  takeTenant,
  testTenant
} from "../../service"
import { poolQueryable } from "../../store/migrations"
import { PostgresStore } from "../../store/postgres"
import { DigestsSchema, exportTenant, NotMoved } from "../../store/tenant-copy"
import { temporalControllerScoped } from "../controller"
import { databasePool, deployedContent } from "../setup"
import { newKey, readTenantFile, writeTenantFile } from "./file"

// The operator's command that moves a tenant from one installation to another, one step at a time (docs/hosts.md, "Moving
// a tenant"). It is in the API's image and works on the API's database and Temporal, with the API's settings. It knows only
// the installation it runs in: what one side has to know of the other is in files, in a folder that whoever runs it carries
// over. deploy/hosts/move.sh does all of that.

const USAGE =
  `move <command> <tenant>, in an installation that the tenant leaves or goes to. <folder> is where its files are.
  where it is
    survey <tenant> <folder>            what it uses here, by name               writes <tenant>.survey.json
    pause  <tenant> <minutes>           starts nothing new, waits that long for what is under way, and stops the rest
    export <tenant> <folder>            its data, for the key of the other side  reads .key.pub, writes .age
    leave  <tenant> <folder> <address>  it works at <address> from now on        reads .written.json
    open   <tenant>                     ends a pause without a move
    erase  <tenant> [--anyway]          deletes what it left here
  where it goes
    plan   <tenant> <folder>            what is in the way, or not there         reads .survey.json
    key    <tenant> <folder>            a key for its data                       writes .key and .key.pub
    import <tenant> <folder>            its data                                 reads .key and .age, writes .written.json
    test   <tenant> <minutes>           its tool servers, and the tests of its jobs, tried here
    open   <tenant> [--lost]            it works here from now on. --lost: although it had moved away from here`

class Usage extends Error {}

const say = (line: string) => Effect.sync(() => console.log(line))
const all = (lines: readonly string[], mark: string) => Effect.forEach(lines, (l) => say(`  ${mark} ${l}`))
const onDisk = <A>(work: () => Promise<A>) =>
  Effect.tryPromise({ try: work, catch: (e) => e instanceof NotMoved ? e : new Unavailable({ cause: e }) })

/** Written whole or not at all, and readable for whoever carries it over. */
const writeWhole = (path: string, text: string, mode = 0o644) =>
  onDisk(async () => {
    await writeFile(`${path}.part`, text, { mode })
    await rename(`${path}.part`, path)
  })
const readAs = <S extends Schema.Decoder<unknown>>(schema: S, path: string) =>
  Effect.flatMap(
    onDisk(() => readFile(path, "utf8")),
    (text) =>
      Effect.mapError(
        Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(text),
        (cause) => new Unavailable({ cause })
      )
  )

const run = Effect.scoped(Effect.gen(function*() {
  const [command = "", name, ...rest] = process.argv.slice(2)
  const usage = Effect.fail(new Usage(USAGE))
  // Files are named by it.
  if (!Schema.is(TenantIdSchema)(name) || !/^[A-Za-z0-9][\w-]*$/.test(name)) return yield* usage
  const tenant = tenantId(name)
  const flag = (it: string) => {
    if (rest.length === 0) return Effect.succeed(false)
    return rest.length === 1 && rest[0] === it ? Effect.succeed(true) : usage
  }
  const words = (n: number) => rest.length === n ? Effect.succeed(rest) : usage
  const minutes = Effect.flatMap(
    words(1),
    ([m = ""]) => /^\d{1,5}$/.test(m) ? Effect.succeed(Number(m) * 60_000) : usage
  )
  const inFolder = (n = 1) =>
    Effect.map(words(n), ([folder = ""]) => (ending: string) => join(folder, `${tenant}.${ending}`))

  // Made without the installation, so that it is on no network when it is made.
  if (command === "key") {
    const file = yield* inFolder()
    const { identity, recipient } = yield* Effect.promise(newKey)
    yield* writeWhole(file("key"), identity, 0o600)
    yield* writeWhole(file("key.pub"), recipient)
    return
  }

  const pool = yield* databasePool(yield* Config.Redacted("DATABASE_URL"), 5)
  const db = poolQueryable(pool)
  const store = new PostgresStore(db, 2)
  yield* store.requireMigrated()
  const secrets = yield* secretsProvider()
  const { scopes, ...content } = yield* deployedContent(secrets)
  yield* Config.String("TEMPORAL_ADDRESS") // without it nobody would know what is under way
  const controller = yield* temporalControllerScoped(
    yield* temporalAccess(temporalCredential(secrets)),
    Object.keys(scopes.tenants).map(tenantId)
  )
  // Nobody signs in to a command: whoever can run it holds the installation's settings.
  const nobody = { authenticate: () => Effect.fail(new Unauthenticated()) }
  const inApi = Effect.provide(apiLayer({ store, auth: nobody, controller, scopes, ...content, cedar: CedarLive }))

  switch (command) {
    case "survey": {
      const file = yield* inFolder()
      const survey = yield* inApi(surveyTenant(db, secrets, tenant))
      yield* writeWhole(file("survey.json"), JSON.stringify(survey, null, 2))
      return yield* say(
        `${tenant}: ${survey.jobs.length} jobs, ${Object.keys(survey.agents).length} agents from git, ${
          Object.keys(survey.servers).length
        } tool servers, ${survey.open.length} runs under way`
      )
    }
    case "plan": {
      const file = yield* inFolder()
      const survey = yield* readAs(SurveySchema, file("survey.json"))
      if (survey.tenant !== tenant) return yield* usage
      const { missing, notes, stops } = yield* inApi(planMove(db, secrets, survey))
      if (stops.length > 0) yield* Effect.andThen(say("in the way:"), all(stops, "x"))
      if (missing.length > 0) {
        yield* Effect.andThen(say("not here, so what uses it would not work:"), all(missing, "!"))
      }
      if (notes.length > 0) yield* Effect.andThen(say("to know:"), all(notes, "-"))
      if (stops.length > 0) return yield* Effect.fail(new NotMoved({ reason: `${tenant} cannot come here yet` }))
      return yield* say(missing.length === 0 ? `${tenant} can come here` : `${tenant} can come here, but see above`)
    }
    case "pause": {
      const waitMs = yield* minutes
      yield* inApi(pauseTenant(tenant))
      yield* say(`${tenant} is paused: nothing new starts`)
      const stopped = yield* inApi(drainTenant(tenant, { waitMs }, say))
      if (stopped.length === 0) return yield* say("every run has ended by itself")
      return yield* Effect.andThen(say("stopped, to be started again where it goes to:"), all(stopped, "-"))
    }
    case "export": {
      const file = yield* inFolder()
      const recipient = (yield* onDisk(() => readFile(file("key.pub"), "utf8"))).trim()
      const now = yield* nowIso
      const { tables } = yield* onDisk(() =>
        writeTenantFile(file("age"), recipient, (write) => exportTenant(db, tenant, now, write))
      )
      return yield* say(`read ${counted(tables)}`)
    }
    case "import": {
      const file = yield* inFolder()
      const identity = (yield* onDisk(() => readFile(file("key"), "utf8"))).trim()
      const { tables } = yield* inApi(takeTenant(db, tenant, readTenantFile(file("age"), identity)))
      yield* writeWhole(file("written.json"), JSON.stringify(tables))
      yield* onDisk(() => rm(file("age")))
      yield* onDisk(() => rm(file("key")))
      return yield* say(`wrote ${counted(tables)}, the same as were read`)
    }
    case "test": {
      const waitMs = yield* minutes
      const tried = yield* inApi(testTenant(tenant, { waitMs }))
      if (tried.length === 0) return yield* say("no job has a test, and there is no tool server to install")
      for (const { problem, what } of tried) {
        yield* say(`  ${problem === undefined ? "ok" : "!!"} ${what}${problem === undefined ? "" : `: ${problem}`}`)
      }
      if (tried.some((t) => t.problem !== undefined)) {
        return yield* Effect.fail(new NotMoved({ reason: "not everything of it works here yet" }))
      }
      return
    }
    case "leave": {
      const file = yield* inFolder(2)
      const to = yield* Effect.mapError(
        Schema.decodeUnknownEffect(Schema.URLFromString)(rest[1]),
        () => new Usage("the address is not one: https://...")
      )
      if (!["http:", "https:"].includes(to.protocol)) return yield* usage
      const tables = yield* readAs(DigestsSchema, file("written.json"))
      yield* inApi(letTenantGo(db, tenant, to.href.replace(/\/+$/, ""), tables))
      return yield* say(`${tenant} works at ${to.href} from now on: calls for it here are passed on`)
    }
    case "open": {
      const lost = yield* flag("--lost")
      yield* inApi(openTenant(tenant, lost))
      return yield* say(`${tenant} works here`)
    }
    case "erase": {
      const anyway = yield* flag("--anyway")
      const tables = yield* inApi(eraseLeftTenant(db, tenant, anyway))
      return yield* say(tables ? `deleted ${counted(tables)} of ${tenant}` : `${tenant} was erased before`)
    }
    default:
      return yield* usage
  }
}))

const counted = (tables: typeof DigestsSchema.Type) => {
  const rows = (names: readonly string[]) => names.reduce((n, name) => n + (tables[name]?.rows ?? 0), 0)
  return `${rows(["runs"])} runs with ${rows(["run_events", "audit"])} entries, and ${
    rows(Object.keys(tables).filter((t) => !["runs", "run_events", "audit"].includes(t)))
  } other rows`
}

const inWords = (e: unknown): string => {
  if (e instanceof Unavailable) return inWords(e.cause)
  return e instanceof Error ? (e.message || e.name) + (e.cause === undefined ? "" : `: ${inWords(e.cause)}`) : String(e)
}

const exit = await Effect.runPromiseExit(run)
if (Exit.isFailure(exit)) {
  const e = Option.getOrElse(Cause.findErrorOption(exit.cause), () => Cause.squash(exit.cause))
  console.error(inWords(e))
  process.exitCode = e instanceof Usage ? 2 : 1
}
