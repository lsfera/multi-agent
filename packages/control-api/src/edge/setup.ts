import { peersRoot } from "@agent-platform/arc-a2a/peers"
import { configProvider, type SecretStore, tenantsRoot } from "@agent-platform/arc-config"
import { dbCatalogRoot } from "@agent-platform/arc-db"
import { skillsRoot } from "@agent-platform/arc-llm/skills"
import { Config, Effect, Option, Redacted } from "effect"
import { loadDataSources } from "../catalog/data-sources"
import { loadPackCatalog, packsRoot } from "../catalog/packs"
import { loadPeerCatalog } from "../catalog/peers"
import { loadPluginCatalog } from "../catalog/plugins-mcp"
import { loadSkillCatalog } from "../catalog/skills"
import { Unavailable } from "../domain/errors"
import { type Job, loadJobs } from "../domain/jobs"
import { loadScopes } from "../domain/scopes"
import { storePool } from "../store/migrations"

// What a program of the control API's reads of its installation as it starts: the server, and the operator's command that
// moves a tenant (move/main.ts).

/** A pool of connections to the platform's database, closed with the scope. */
export const databasePool = (url: Redacted.Redacted<string>, max: number) =>
  Effect.acquireRelease(
    Effect.sync(() => storePool(Redacted.value(url), max)),
    (p) => Effect.promise(() => p.end().catch(() => {})) // a finalizer never fails
  )

/** The reviewed content: who the tenants are and what they may use, the jobs in git, and the catalogs. */
export const deployedContent = Effect.fn("setup.deployedContent")(function*(secrets: SecretStore) {
  // CONFIG_PROVIDER says where the documents are; SCOPES_FILE, TENANTS_DIR and JOBS_DIR locate them for the file provider.
  // TENANTS_DIR (the repository's tenants/, unless JOBS_DIR says where the jobs are): a folder for each tenant, with the
  // agents, jobs and skills that are only its own.
  const jobsDir = yield* Config.option(Config.String("JOBS_DIR"))
  const tenantsDir = Option.orElse(
    yield* Config.option(Config.String("TENANTS_DIR")),
    () => Option.isSome(jobsDir) ? Option.none() : Option.some(tenantsRoot)
  )
  const scopesFile = yield* Config.String("SCOPES_FILE").pipe(
    Config.withDefault(new URL("../../../../config/scopes.json", import.meta.url).pathname)
  )
  const documents = yield* configProvider({
    documents: { "scopes.json": scopesFile },
    folders: {
      ...(Option.isSome(jobsDir) ? { jobs: jobsDir.value } : {}),
      ...(Option.isSome(tenantsDir) ? { tenants: tenantsDir.value } : {})
    }
  })
  const scopes = yield* loadScopes(documents)
  // Right for content that serves several installations, and what a misspelt name looks like. (A tenant has no dot in its
  // name here: README.md is not one.)
  const strangers = (yield* documents.list("tenants").pipe(Effect.mapError((cause) => new Unavailable({ cause }))))
    .filter((t) => !t.includes(".") && !Object.hasOwn(scopes.tenants, t))
  if (strangers.length > 0) {
    yield* Effect.logWarning(`not used, as scopes.json has no such tenant: the content of ${strangers.join(", ")}`)
  }
  const jobs: readonly Job[] = yield* loadJobs(documents, Object.keys(scopes.tenants))
  const unknownTeam = jobs.find((j) => j.team && !scopes.tenants[j.tenant]?.teams.includes(j.team))
  if (unknownTeam) {
    return yield* Effect.fail(new Unavailable({ cause: `job ${unknownTeam.id}: unknown team ${unknownTeam.team}` }))
  }

  const catalogDir = yield* Config.String("CATALOG_DIR").pipe(
    Config.withDefault(new URL("../../../../mcp-catalog", import.meta.url).pathname)
  )
  const plugins = yield* loadPluginCatalog(catalogDir, secrets)
  const dataSources = yield* loadDataSources(
    yield* Config.String("DB_CATALOG_DIR").pipe(Config.withDefault(dbCatalogRoot))
  )
  // A release holds each source of tools under its id: a data source and a catalog server cannot share one.
  const shared = dataSources.list().find((d) => plugins.list().some((p) => p.id === d.id))
  if (shared) {
    return yield* Effect.fail(new Unavailable({ cause: `${shared.id} is both a data source and a catalog server` }))
  }

  const skills = yield* loadSkillCatalog(
    yield* Config.String("SKILLS_DIR").pipe(Config.withDefault(skillsRoot)),
    Option.isSome(tenantsDir) ? { folder: tenantsDir.value, tenants: Object.keys(scopes.tenants) } : undefined
  )

  const peers = yield* loadPeerCatalog(yield* Config.String("PEER_CATALOG_DIR").pipe(Config.withDefault(peersRoot)))

  const packs = yield* loadPackCatalog(yield* Config.String("PACKS_DIR").pipe(Config.withDefault(packsRoot)))

  return { scopes, jobs, plugins, dataSources, skills, peers, packs }
})
