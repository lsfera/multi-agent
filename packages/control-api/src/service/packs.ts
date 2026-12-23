import {
  type PackInstall,
  type PackPlan,
  PackSchema,
  type PackSettingView,
  type PacksView,
  type PackUploaded,
  type PackView,
  type TenantId
} from "@agent-platform/contracts"
import { Effect, Option, Schema } from "effect"
import { packFromZip } from "../catalog/pack-file"
import { nowIso } from "../domain/clock"
import { BadRequest, Conflict, NotFound } from "../domain/errors"
import type { Job } from "../domain/jobs"
import { defaultOf, inOrder, type Pack, type PackSetting, settingTarget } from "../domain/packs"
import type { User } from "../domain/types"
import {
  agentVersion,
  integrationVersion,
  jobVersion,
  packVersion,
  skillVersion,
  typedVersion
} from "../domain/versions"
import type { ConfigStore, DefinitionStore, PackDefinitions, PackStore, PackUpload, VersionStore } from "../store/store"
import { holdings, worldOf } from "./checks"
import { mayReadKeys } from "./config"
import { allowed, filterAllowed, keepVersion, oneAtATime, PacksTag, parse, require_, store } from "./core"
import { reconcileSchedules, tenantJobContexts } from "./jobs"
import { type Drafted, keysToBind, type Offered, planInstall, planRemoval, toAdmit } from "./pack-plan"

// Agent packs (docs/agent-packs-plan.md): a tenant lists them, installs one, upgrades it or changes its settings, removes
// or detaches it. Each change is previewed (pack-plan.ts), then made again under a lock and written whole, or not at all
// if it is no longer the one that was read. A pack comes from git, or from a file the tenant uploaded, which only that
// tenant sees.

const definitions = (user: User) => ({ type: "Definition", id: "-", tenant: user.tenant }) as const
const integrations = (user: User) => ({ type: "Integration", id: "-", tenant: user.tenant }) as const

/** Installing does nothing its admin could not do by hand, so it asks for the same two permissions. */
const mayInstall = (user: User) =>
  Effect.andThen(
    require_(user, "definitions/write", definitions(user)),
    require_(user, "integrations/write", integrations(user))
  )

/** An audit entry about a pack: ids and versions, never what a part says. */
const entry = (user: User, ts: string, what: string) => ({
  runId: "-",
  ts,
  step: "pack",
  outcome: `${user.tenant} pack ${what} by ${user.id}`
})

/** An uploaded pack, as it was kept. None when this release can no longer read it: then it has to be uploaded again. */
const fromUpload = Effect.fnUntraced(function*(upload: PackUpload) {
  const kept = yield* store((s: VersionStore) => s.getVersion(upload.tenant, "pack", upload.hash))
  const version = kept ? yield* Effect.option(typedVersion(kept)) : Option.none()
  if (Option.isSome(version) && version.value.kind === "pack") {
    const { content, hash } = version.value
    return [{ pack: { ...content, hash }, origin: "file", upload } satisfies Offered]
  }
  yield* Effect.logWarning(`the uploaded pack ${upload.id} (${upload.hash}) of ${upload.tenant} cannot be read`)
  return []
})

/** The packs in git, and what the tenant uploaded. One in git wins its id. */
const available = Effect.fnUntraced(function*(tenant: TenantId) {
  const git = (yield* PacksTag).list()
  const uploads = yield* store((s: PackStore) => s.listPackUploads(tenant))
  return {
    git: git.map((pack): Offered => ({ pack, origin: "git" })),
    uploads: uploads.filter((u) => !git.some((p) => p.id === u.id))
  }
})

/** The pack with this id, whole. */
const offered = Effect.fnUntraced(function*(tenant: TenantId, id: string) {
  const { git, uploads } = yield* available(tenant)
  const upload = uploads.find((u) => u.id === id)
  const [found] = upload ? yield* fromUpload(upload) : git.filter((o) => o.pack.id === id)
  return found
})

/** Said for a required one too, whose example is not given as a default. */
const inputType = (example: unknown) => {
  const type = typeof example
  return type === "string" || type === "number" || type === "boolean" ? { type } : {}
}

const settingView = (pack: Pack) => (s: PackSetting): PackSettingView => {
  const of = settingTarget(s)
  const value = s.required ? undefined : defaultOf(pack, s)
  return {
    id: s.id,
    label: s.label,
    kind: s.kind,
    ...(of === undefined ? {} : { of }),
    ...(s.kind === "input" ? { field: s.field, ...inputType(defaultOf(pack, s)) } : {}),
    required: s.required === true,
    ...(value === undefined ? {} : { default: value })
  }
}

const lists = (r: Readonly<Record<string, readonly string[]>>) =>
  Object.fromEntries(Object.entries(r).map(([id, names]) => [id, [...names]]))

const packView = ({ origin, pack: p, upload }: Offered): PackView => ({
  id: p.id,
  title: p.title,
  version: p.version,
  description: p.description,
  hash: p.hash,
  origin,
  ...(upload ? { uploadedBy: upload.uploadedBy, uploadedAt: upload.uploadedAt } : {}),
  parts: [
    ...p.integrations.map(({ id }) => ({ kind: "integration" as const, id, name: id })),
    ...p.skills.map(({ id }) => ({ kind: "skill" as const, id, name: id })),
    ...inOrder(p.agents).map(({ id, name }) => ({ kind: "agent" as const, id, name })),
    ...p.jobs.map(({ id, name }) => ({ kind: "job" as const, id, name }))
  ],
  settings: p.settings.map(settingView(p)),
  requires: {
    servers: lists(p.requires.servers),
    databases: lists(p.requires.databases),
    peers: [...p.requires.peers],
    tools: [...p.requires.tools]
  }
})

/** Does a summary say all that this release says? One kept before an input said its type does not. */
const says = (p: PackView) => p.settings.every((s) => s.kind !== "input" || s.type !== undefined)

/** An uploaded pack as a list shows it: from the summary kept with it, and from the pack itself only if that is of another release. */
const uploadView = Effect.fnUntraced(function*(upload: PackUpload) {
  const kept = Schema.decodeUnknownOption(PackSchema)(upload.summary, { onExcessProperty: "error" })
  return Option.isSome(kept) && says(kept.value) ? [kept.value] : (yield* fromUpload(upload)).map(packView)
})

/**
 * What the tenant has installed, with what people still have to do for it, as things are now. That says which keys are
 * not bound and which jobs are not admitted, so it is only for those who may read both.
 */
const installed = Effect.fnUntraced(function*(user: User) {
  const installs = yield* store((s: PackStore) => s.listPackInstalls(user.tenant))
  if (installs.length === 0) return []
  const h = yield* holdings(user.tenant)
  const w = worldOf(user.tenant, h)
  const bindings = yield* store((s: ConfigStore) => s.listBindings(user.tenant))
  const jobs = yield* tenantJobContexts(user)
  const readable = yield* filterAllowed(jobs, (c) => allowed(user, "jobs/read", c.ref))
  const seesKeys = yield* mayReadKeys(user)
  return installs.map((i) => {
    const ours = ({ job }: { readonly job: Job }) => i.parts.some((p) => p.kind === "job" && p.id === job.id)
    const mine = jobs.filter(ours)
    if (!seesKeys || readable.filter(ours).length < mine.length) return i
    return {
      ...i,
      todo: [
        ...keysToBind(w, h, mine.map((c) => c.job), bindings),
        ...toAdmit(mine.filter((c) => c.status !== "admitted").map((c) => c.job))
      ]
    }
  })
})

export const listPacks = Effect.fn("api.listPacks")(function*(user: User) {
  yield* require_(user, "definitions/read", definitions(user))
  const { git, uploads } = yield* available(user.tenant)
  const own = (yield* Effect.forEach(uploads, uploadView)).flat()
  return {
    packs: [...git.map(packView), ...own].sort((a, b) => a.id.localeCompare(b.id)),
    installed: yield* installed(user),
    canInstall: (yield* allowed(user, "definitions/write", definitions(user))) &&
      (yield* allowed(user, "integrations/write", integrations(user)))
  } satisfies PacksView
})

const SettingsBody = Schema.Record(Schema.String, Schema.Unknown)
const PlanBody = Schema.Struct({
  settings: SettingsBody,
  /**
   * When the pack was last installed or changed, as whoever chose these settings saw it: null when it was not there. The
   * settings sent are all of them, so ones chosen over an older record would quietly undo what was changed since.
   */
  over: Schema.optional(Schema.NullOr(Schema.String))
})

const found = Effect.fnUntraced(function*(tenant: TenantId, id: string) {
  return (yield* offered(tenant, id)) ?? (yield* Effect.fail(new NotFound()))
})
const installOf = Effect.fnUntraced(function*(tenant: TenantId, id: string) {
  const installs = yield* store((s: PackStore) => s.listPackInstalls(tenant))
  return installs.find((i) => i.packId === id) ?? (yield* Effect.fail(new NotFound()))
})

/** What installing it would do; for a tenant that has it, upgrading it or changing its settings. */
export const planPack = Effect.fn("api.planPack")(function*(user: User, id: string, body: unknown) {
  yield* mayInstall(user)
  const { over, settings } = yield* parse(PlanBody, body)
  const { before, plan } = yield* planInstall(user, yield* found(user.tenant, id), settings, yield* nowIso)
  if (over !== undefined && over !== (before?.installedAt ?? null)) {
    return yield* Effect.fail(
      new Conflict({
        reason: "someone installed, changed or removed this pack since you opened it: close this and open it again"
      })
    )
  }
  return plan
})

export const planPackRemoval = Effect.fn("api.planPackRemoval")(function*(user: User, id: string) {
  yield* mayInstall(user)
  return yield* planRemoval(user, yield* installOf(user.tenant, id))
})

/** The hash of the preview that was read. Required: without it, what is done might not be what was read. */
const Read = Schema.NonEmptyString
const InstallBody = Schema.Struct({ settings: SettingsBody, plan: Read })
const RemoveBody = Schema.Struct({ plan: Read })
const CHANGED = "something changed since the preview: read it again"

/** Only what was read is done, and only when nothing stands in its way. */
const mustHold = (plan: PackPlan, read: string, what: "installed" | "removed") => {
  const [blocker] = plan.blockers
  return plan.hash !== read
    ? Effect.fail(new Conflict({ reason: CHANGED }))
    : blocker
    ? Effect.fail(new Conflict({ reason: `this cannot be ${what} yet: ${blocker.reason}` }))
    : Effect.void
}

/** Changes what the tenant has, then the schedules. */
const changing = <A, E, R>(user: User, change: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    yield* oneAtATime(change, user)
    // What was written stands whatever Temporal says now: what is owed is made good later (SchedulesTag).
    yield* Effect.catch(
      reconcileSchedules(user.tenant),
      (e) => Effect.logWarning("the schedules could not be checked after a change of a pack", e)
    )
    return { ok: true }
  })

/** What a plan does to its parts, for the audit: ids, never what a part says. */
const done = (plan: PackPlan) =>
  plan.parts.filter((p) => p.change !== "same").map((p) => `${plan.installed ? `${p.change} ` : ""}${p.kind} ${p.id}`)
    .join(", ") || "no part"

/** The definitions to write of a pack's parts: those it adds, and those that take other content, which keep who made them. */
const writes = Effect.fnUntraced(function*(user: User, drafted: Drafted, plan: PackPlan, at: string) {
  const { tenant } = user
  const by = { tenant, createdBy: user.id, createdAt: at }
  const all: PackDefinitions = {
    integrations: drafted.integrations,
    skills: drafted.skills,
    agents: drafted.agents.map((spec) => ({ id: spec.id, spec, ...by })),
    jobs: drafted.jobs.map((job) => ({ id: job.id, job, ...by }))
  }
  const only = (change: "add" | "change", d: PackDefinitions): PackDefinitions => {
    const of = (kind: "integration" | "skill" | "agent" | "job") => (x: { readonly id: string }) =>
      plan.parts.some((p) => p.kind === kind && p.id === x.id && p.change === change)
    return {
      integrations: d.integrations.filter(of("integration")),
      skills: d.skills.filter(of("skill")),
      agents: d.agents.filter(of("agent")),
      jobs: d.jobs.filter(of("job"))
    }
  }
  if (!plan.installed) return { added: only("add", all), changed: only("change", all) }
  const saved = yield* Effect.all({
    integrations: store((s: DefinitionStore) => s.listIntegrations(tenant)),
    skills: store((s: DefinitionStore) => s.listSkillDefinitions(tenant)),
    agents: store((s: DefinitionStore) => s.listAgentDefinitions(tenant)),
    jobs: store((s: DefinitionStore) => s.listJobDefinitions(tenant))
  })
  const again = <D extends { readonly id: string }>(now: readonly D[], d: D) => {
    const was = now.find((x) => x.id === d.id)
    return was ? { ...was, updatedBy: user.id, updatedAt: at } : d
  }
  return {
    added: only("add", all),
    changed: only("change", {
      integrations: all.integrations.map((i) => {
        const was = saved.integrations.find((x) => x.id === i.id)
        return was ? { ...i, createdBy: was.createdBy, createdAt: was.createdAt } : i
      }),
      skills: all.skills.map((d) => ({ ...again(saved.skills, d), skill: d.skill })),
      agents: all.agents.map((d) => ({ ...again(saved.agents, d), spec: d.spec })),
      jobs: all.jobs.map((d) => ({ ...again(saved.jobs, d), job: d.job }))
    })
  }
})

/**
 * Does what was previewed: every part, the record of the pack and the audit entry, or nothing. For a tenant that has the
 * pack, a part that stays the same is not written, so a job that uses only such parts stays admitted; the others wait for
 * a manager, as all do after a first install.
 */
export const installPack = Effect.fn("api.installPack")(function*(user: User, id: string, body: unknown) {
  yield* mayInstall(user)
  const { plan: read, settings } = yield* parse(InstallBody, body)
  return yield* changing(
    user,
    Effect.gen(function*() {
      const at = yield* nowIso
      const offer = yield* found(user.tenant, id)
      const { before, drafted, plan, removed } = yield* planInstall(user, offer, settings, at)
      yield* mustHold(plan, read, "installed")
      const { added, changed } = yield* writes(user, drafted, plan, at)
      // Before anything points at them. One that is left behind by an install that fails does no harm.
      yield* Effect.forEach(
        [
          packVersion(offer.pack),
          ...[added, changed].flatMap((d) => [
            ...d.integrations.map(integrationVersion),
            ...d.skills.map((s) => skillVersion(s.skill)),
            ...d.agents.map((a) => agentVersion(a.spec)),
            ...d.jobs.map((j) => jobVersion(j.job))
          ])
        ],
        (v) => keepVersion(user.tenant, user.id, v),
        { discard: true }
      )
      const { hash, origin, title, version } = plan.pack
      const what = !before
        ? `${id} installed from ${origin} (${hash}: ${done(plan)})`
        : before.hash === hash
        ? `${id} settings changed (${hash}: ${done(plan)})`
        : `${id} upgraded from ${origin} (${before.hash} to ${hash}: ${done(plan)})`
      const written = yield* store((s: PackStore) =>
        s.installPack({
          install: {
            tenant: user.tenant,
            packId: id,
            title,
            version,
            hash,
            origin,
            settings,
            parts: plan.parts.filter((p) => p.change !== "remove")
              .map((p) => ({ kind: p.kind, id: p.id, version: p.version })),
            installedBy: user.id,
            installedAt: at
          },
          ...added,
          ...(before ? { upgrade: { from: before, changed, removed } } : {}),
          audit: entry(user, at, what)
        })
      )
      if (!written) {
        return yield* Effect.fail(
          new Conflict({ reason: before ? CHANGED : "an id was taken since the preview: read it again" })
        )
      }
    })
  )
})

/**
 * Takes the pack away with every part, as previewed. Refused while something else needs one of them. Versions, runs and
 * the audit stay.
 */
export const removePack = Effect.fn("api.removePack")(function*(user: User, id: string, body: unknown) {
  yield* mayInstall(user)
  const { plan: read } = yield* parse(RemoveBody, body)
  return yield* changing(
    user,
    Effect.gen(function*() {
      const before = yield* installOf(user.tenant, id)
      const plan = yield* planRemoval(user, before)
      yield* mustHold(plan, read, "removed")
      const audit = entry(user, yield* nowIso, `${id} removed (${before.hash}: ${done(plan)})`)
      if (!(yield* store((s: PackStore) => s.removePack(before, audit)))) {
        return yield* Effect.fail(new Conflict({ reason: CHANGED }))
      }
    })
  )
})

/** Its parts become ordinary definitions, to change or delete by hand, and there are no more upgrades. */
export const detachPack = Effect.fn("api.detachPack")(function*(user: User, id: string) {
  yield* mayInstall(user)
  const audit = entry(user, yield* nowIso, `${id} detached`)
  if (!(yield* store((s: PackStore) => s.detachPack(user.tenant, id, audit)))) return yield* Effect.fail(new NotFound())
  return { ok: true }
}, oneAtATime)

const MAX_UPLOADED_PACKS = 20

/** Keeps a pack from a file, for this tenant only. It installs nothing: that is previewed and done as for one in git. */
export const uploadPack = Effect.fn("api.uploadPack")(function*(user: User, file: Uint8Array) {
  yield* mayInstall(user)
  const pack = yield* Effect.mapError(packFromZip(file), (e) => new BadRequest({ reason: e.message }))
  if ((yield* PacksTag).list().some((p) => p.id === pack.id)) {
    return yield* Effect.fail(new Conflict({ reason: `${pack.id} is a pack in git` }))
  }
  const { hash, id } = pack
  const uploads = yield* store((s: PackStore) => s.listPackUploads(user.tenant))
  const before = uploads.find((u) => u.id === id)
  if (before?.hash === hash) return { id, hash } satisfies PackUploaded
  if (!before && uploads.length >= MAX_UPLOADED_PACKS) {
    return yield* Effect.fail(new BadRequest({ reason: `no more than ${MAX_UPLOADED_PACKS} uploaded packs` }))
  }
  yield* keepVersion(user.tenant, user.id, packVersion(pack))
  const at = yield* nowIso
  const upload = { tenant: user.tenant, id, hash, uploadedBy: user.id, uploadedAt: at }
  const summary = packView({ pack, origin: "file", upload })
  yield* store((s: PackStore) => s.putPackUpload({ ...upload, summary }, entry(user, at, `${id} uploaded (${hash})`)))
  return { id, hash } satisfies PackUploaded
}, oneAtATime)

/** Takes an uploaded pack off the list. One that is installed stays installed, and its versions are kept. */
export const deletePackFile = Effect.fn("api.deletePackFile")(function*(user: User, id: string) {
  yield* mayInstall(user)
  const audit = entry(user, yield* nowIso, `${id} file removed`)
  if (!(yield* store((s: PackStore) => s.deletePackUpload(user.tenant, id, audit)))) {
    return yield* Effect.fail(new NotFound())
  }
  return { ok: true }
})
