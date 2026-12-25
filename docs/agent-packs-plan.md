# Agent packs: install an agent and its parts as one

Written 2026-12-23, from Luca's request for a better way to manage agent installation. All seven decisions were
accepted as recommended the same day. Items marked [Unverified] are not confirmed. Each iteration is its own branch from
`main`, merged when CI is green.

| Iteration | Status |
|---|---|
| K1 Format and preview | built 2026-12-23 |
| K2 Install and detach, packs from a file | built 2026-12-23 |
| K3 Console | built 2026-12-23 |
| K4 Upgrade, settings and removal | built 2026-12-23 |
| K5 Revenue as the first real pack | built 2026-12-23 |

## Context
An agent that does a job is several things: the revenue example is one API integration, six agents, two skills and three
jobs. Nothing records that they belong together, so today:

- **Setting up is by hand and in order.** The integration, then the skills, the members of a team, its lead, the jobs.
  Skills from git, webhook secrets and key hosts are listed in `config/scopes.json`, which takes a deployment.
- **Agents in git are not chosen per tenant.** Every worker loads all of `AGENTS_DIR`, whatever its tenant, and leaves
  out the agents whose tools the tenant lacks. (Since 2026-12-24 a tenant's own are in `tenants/<tenant>`, for it alone.)
- **There is no upgrade and no removal.** Each part is found and changed by hand.
- **`demo.json` with `demo-test` automates part of it**, for development only: it adds integrations, grants servers, and
  tests and admits jobs. It does not install agents, skills or jobs, which must be in the repository's folders already.

An **agent pack** is a reviewed folder that names all the parts. A tenant admin previews it, installs it, changes its
settings, upgrades it or removes it as one thing. A manager still admits each job, as now.

Ways considered: a command line over today's API (small, but nothing remembers what belongs together, so upgrade and
removal have to guess), and a file per tenant in git that the platform applies (no self-service, and a rule is needed for
when git and the console disagree). (`pack-desk` and `management-pack` in the pattern examples are unrelated.)

## Design

### The folder
```
packs/revenue/
  pack.json                       format, id, title, version, description, settings, requires
  integrations/backoffice.json    as the console sends one, plus its OpenAPI document beside it
  agents/*.spec.json
  skills/<id>/SKILL.md
  jobs/*.job.json                 without `tenant`, which is the installer's
```
- Read strictly by the API at startup from `PACKS_DIR` (default `packs/`): a bad pack stops the API, as in the other
  catalogs. It ships in the content image. **Workers need nothing new**: installed parts are stored as console
  definitions are, and workers already fetch those.
- **The files are the list of parts.** A file that is not a part is refused, so nothing in the folder is ignored
  ([packs/README.md](../packs/README.md) has the exact names).
- A pack's identity is the hash of everything in the folder. `version` is for people.
- A pack holds no secret, key or approval. `requires` names what it uses but does not carry: catalog servers, data
  sources, peers, or the tools of an integration that is not its own.
- Its skills are saved as the tenant's own, so they need no line in `scopes.json`. Text that agents follow is reviewed
  in git with the pack, and again by the manager at admission.

### Settings
What may differ per tenant is a closed list, declared in `pack.json` with a label. What the part's own file says is the
default, unless the setting is `required`: then it is only an example. The kinds: an integration's address and key
name, the model of the pack's agents, and a job's schedule, webhook secret name and fixed input. No templates inside
instructions or skills. A setting ends up in the part itself, so it is in the part's version and in the release a
manager admits.

### Preview
`POST /api/packs/:id/plan` with the settings changes nothing and answers:
- **Parts** to add, change or remove, and those that stay as they are.
- **Blocked by**, each with who can solve it: an id already in use, a key name not allowed for that host, a webhook
  secret not in `hookSecrets`, an A2A client the tenant does not list, a catalog server not granted, a data source or
  peer the tenant lacks, a limit exceeded. For `scopes.json` it shows the line to add. It never grants anything itself.
- **Still to do after**: keys to bind, jobs to admit.
- **What it interrupts** (upgrade and removal): admissions that go stale, and how many runs are under way.
- A hash of all this. Installing sends it back, and is refused (409) if anything changed meanwhile, as admission does
  with a release.

For example, `lead-qualification` uses the secret `crm-hook`, which was not in acme's `hookSecrets`. It worked only because
jobs in git skip that check; the preview says so (K5 added it).

### Install
1. Cedar: `definitions/write` and `integrations/write`, both. An install does nothing its admin could not do by hand, so
   the policy does not change. Reading packs is `definitions/read`.
2. Under `withLock("definitions:<tenant>")`, make the plan again, compare the hash, and refuse if anything blocks it.
3. Keep the version of each part, and of the pack (a new kind, `pack`). Versions are append-only, so one left behind by a
   failed install does no harm.
4. **One database transaction** writes every part, the install record and the audit entry, or nothing. An id taken
   meanwhile rolls it all back.
5. Reconcile the schedules. If Temporal cannot be reached, the install stands and the reconcile is owed and tried again.

The record is `pack_installs (tenant, pack_id, doc)`: the pack's hash and version, the settings, each part with its
version, who and when. Parts arrive together, so a worker normally starts again once for the whole pack.

### Parts of a pack are locked
Changing or deleting one by hand is refused ("belongs to pack revenue"), as it is for a part defined in git. Otherwise
an upgrade would overwrite someone's edit or have to merge it. To change more than the settings allow, an admin
**detaches** the pack: the record goes, the parts stay as ordinary console definitions, and there are no more upgrades.
A part belongs to one pack only.

### Upgrade and removal
- **Upgrade** when the catalog's hash differs from the installed one: the same preview, then one transaction. A part
  whose content is unchanged is not written, so a job that uses only such parts stays admitted. The others go stale
  until a manager admits them, and a run under way on a changed agent stops, as after any edit.
- **Changing settings** is an upgrade to the same pack.
- **Removal** deletes the parts, their admissions and the tests kept of the agents. It is refused while something
  outside the pack uses a part: an agent its tools, skills or members, a job its agents. Versions, runs and audit stay.

### Packs from a file
Luca's idea, accepted 2026-12-23 (decision 7): a tenant admin may also upload a pack as one file, a **zip of the same
folder**, besides the packs in git. The folder stays what is written and reviewed; the zip is how it travels. Built with
K2, without a page in the console yet.
- **The same rules:** `parsePack` checks the texts of the files, wherever they were read, and the hash is over the
  content. So an uploaded pack is held to the same rules, and has the same identity as the same pack in git.
- **It skips the review in git.** An admin can already type the same things in the console, and a manager still admits
  each job. But a file brings many instructions at once, so the preview shows the text of every agent and skill, and
  the admission screen says that the pack came from a file.
- **It belongs to the tenant that uploaded it.** Other tenants do not see it, and it cannot take the id of a pack in git.
- **It is kept** as a version (kind `pack`), to install and later compare it. A newer file of the same id takes the
  place of the earlier one in the list; what is installed stays as it is until it is upgraded.
- **It is input, not a repository file.** A bad one is a 400 with every problem, never a stopped API. At most 1 MiB, 4 MiB
  unpacked and 200 files, and 20 uploaded packs for a tenant. Nothing is written to disk.
- **It is read with Node's own zip reader** (`node:zlib`, from 26.8), which is still marked experimental and says so once
  in the log. No dependency was added; `pack-file.test.ts` covers what is relied on, and `fflate` is the way out if the
  API changes.

## What has to change first
- **The checks look at what is saved.** `checkedSpec` and `checkedJob` read tools, skills, team members and agents from
  the store, so a pack's lead would fail for members that are not saved yet. They must take the set to check against:
  what is saved plus what the pack adds. This is the main refactor, and it keeps one set of rules for the console and
  packs.
- **Job ids are unique across all tenants** (primary key, schedule id and `/hooks/<job>`), so two tenants cannot install
  the same pack as it is. Decision 1.
- **The console's job form lacks fields that jobs in git have** (`maxStringLength`, `startPaused`, `team`). A pack's job is
  read with `JobSchema`, then held to the same limits.
- **An integration cannot be replaced**, only deleted and saved again. An upgrade needs that inside its transaction.
- **An id that a git agent has registered is taken.** An example that becomes a pack leaves `agents/specs`, `jobs` and
  `skills`.

## Iterations
**K1. Format and preview.** The loader and its strict schema, a small test pack in `packages/testing`, the refactored
checks, `GET /api/packs` and the plan route.
As built: `catalog/packs.ts` (the strict loader), `domain/packs.ts` (settings), `service/packs.ts` (the preview), and
one set of rules for the console and packs in `domain/definition-rules.ts` and `service/checks.ts`. What a pack gets
wrong for every tenant is found at startup, the rest in the preview. The preview has no "change", "remove" or "what it
interrupts" yet: nothing can be installed, so every part is one to add. K2 and K4 bring them.

Test first: (a) a lead and members that exist only in the pack pass, and the rules for teams still refuse what they
refuse today; (b) each kind of blocker is reported, all at once and not one at a time; (c) a preview writes nothing; (d) a
bad pack stops the API; (e) an operator sees packs and cannot install, and another tenant's installs are not visible.

**K2. Install and detach.** The migration (the next free number: the workspaces plan also counts on 24), a `PackStore`
port in memory and Postgres with the contract test, the install, the lock on parts, the audit, a live topic. Detach
is here because parts are locked from here on, and without it an install could not be undone.
Test first, on real Postgres and Temporal: (a) a failure on the last part leaves nothing behind; (b) a plan that has
changed is refused; (c) two installs at once make one; (d) an installed team runs, its write waits for approval, and
nothing runs before a manager admits it; (e) a part cannot be edited by hand, and can after detaching; (f) Temporal down
during an install.

Also here, as it needs the store: **a pack from a zip**, uploaded, kept and previewed like one in git. Test first: (g) the
same folder in git and in a zip has one hash; (h) a zip that is broken, too large unpacked, or holds a file that is not a
part is a 400 and nothing is kept; (i) another tenant does not see it; (j) it cannot take the id of a pack in git.

As built: `PackStore` (migration 24: `pack_installs` and `pack_uploads`), `installPack`, `detachPack`, `uploadPack` and
`deletePackFile` in `service/packs.ts`, the lock in `service/checks.ts` (`requireNotOfPack`), the zip in
`catalog/pack-file.ts`. The end-to-end test is `apps/worker/test/packs.integration.test.ts`: from an empty tenant to a
refund that a person approved.
- Routes: `POST /api/packs/:id/install` (the settings and the preview's hash), `POST /api/packs/:id/detach`,
  `POST /api/packs` (the body is the zip) and `DELETE /api/packs/:id/file`. The list also gives `installed`, each with its
  parts, so K3 needs nothing more to say which pack a part belongs to.
- The preview gives the text of every agent and skill for any pack, not only an uploaded one.
- **After detaching, the pack cannot be installed again** until its parts are deleted by hand: their ids are taken.
- A zip may hold the folder itself, and what macOS adds to a zip (`__MACOSX`, `.DS_Store`) is passed over.
- An uploaded pack is checked again by today's rules at each preview, as one in git is at each start.
- The review of K2 added limits, as a file may be made to be expensive: a pack requires at most 100 names of a kind, has
  at most 50 settings, and at most 50 problems are said of it. A job may read events of at most 1 MiB, since they are
  read before their signature is checked. An API's document is read up to a count, as references let a small one say
  something endless (this also held for the console's form).
- The console's form does not know all that a job of a pack can say (`ownDatabaseLogin`, `startPaused`, limits on an
  event). Saving such a job by hand, once the pack is detached, keeps them.

**K3. Console.** A Packs page (build group): list, a file picker for a zip, settings form, preview, install, what is
still to do. Agents, Jobs, Skills and APIs say which pack a part belongs to, and so does the admission screen. Console
e2e.

As built:
- Every part's view carries `pack` (its id, title and where it came from), so a page says so without asking for the packs,
  and offers no Edit or Delete for it. The lock itself is the API's.
- What is still to do is worked out at each reading, not kept from the install: a key bound since, or a job admitted
  since, is no longer listed. It names unbound keys and jobs that are not admitted, so only those who may read both get
  it (managers and tenant admins).
- Whoever admits a job reads what each member of its agent's team is told, not only the lead.
- Only settings that were changed are sent, so what a tenant left alone keeps following the pack. A changed setting drops
  the preview.
- A pack from a file says that nobody reviewed it in git: in the list, in the install form, on each part, and where a
  manager admits its job.
- A job also shows what the console's form has no field for (a database login of its own, a schedule that starts paused,
  the limits on an event), and the form says that it keeps it.

**K4. Upgrade, settings and removal.** Test first: (a) an unchanged part keeps its job admitted; (b) a changed one makes
it stale and removes its schedule; (c) removal is refused while something outside uses a part; (d) a removed pack can
be installed again; (e) a failed upgrade leaves the earlier version whole.

As built: `service/pack-plan.ts` (what a change would do), `service/packs.ts` (doing it), `PackStore.installPack` with
`upgrade`, and `PackStore.removePack`. No migration.
- **Installing, upgrading and changing settings are one route**, `POST /api/packs/:id/install`, with one preview: what it
  is follows from what the tenant has. Removal is `POST /api/packs/:id/remove/plan`, then `/remove` with its hash.
- The settings sent are all of them, not only the new ones: one that is left out follows the pack again. The console starts
  its form from those chosen before.
- The same pack with the same settings is refused: there is nothing to do.
- An upgrade is held to today's rules like an install, and may not break what else uses its parts: that is said as "in
  use", as for a removal.
- How many runs are under way is not in the preview's hash. It changes by itself, and a busy tenant could never upgrade.
- A part that changes keeps who made it, and says who changed it. The record says who did the last change.
- **Settings can be changed only while the pack is offered.** Once it is gone from git, or its file was removed, what is
  installed runs on, and can be detached or removed.
- Tests kept of an agent go when the agent does, and stay through an upgrade that changes it.
- The review of K4 found, and this has: a change made by hand takes the same lock as one of a pack, so a removal cannot take
  a part from under an agent that is being saved with it; a preview may say which record its settings were chosen over
  (`over`), and is refused when someone changed the pack since, as the settings sent would undo that; the keys bound to a
  job alone go with the job, also when it is deleted by hand, so a job made again under its id does not use them.
- The end-to-end test does both under a run that waits for an approval: approved after it, that run does nothing.

**K5. Revenue as the first real pack.** Its files move to `packs/revenue`, and `pnpm demo revenue` installs it through the
same API. Docs: `docs/agent-spec.md`, `docs/jobs.md`, a guide to writing a pack.

As built: [`packs/revenue`](../packs/revenue), installed by `pnpm demo revenue` through the console's own routes
(`apps/worker/src/demo-pack.ts`), and the guide in [packs/README.md](../packs/README.md). It has four settings: the back
office's address (required), the model, when the digest is written, and the webhook's secret.
- **The jobs have other ids now** (`acme-collections`), and so has the webhook's address (`/hooks/acme-lead-qualification`).
- **The pattern examples have copies of the two agents they borrowed**, and an API of their own (`office`). Had they used the
  pack's, an agent in git would have kept the pack from ever being removed.
- **An agent that git had can be forgotten.** A worker's registration is kept when the file goes, so whoever ran revenue from
  git could not have installed the pack: its ids stayed taken. A tenant admin now forgets such an agent on the
  Agents page (`DELETE /api/agents/:id`), unless a job there runs it, alone or in a team. Only the registration goes, never an
  agent saved in the console under that id. **Known limit:** nothing records when a worker last announced an agent, so for
  up to 15 seconds after it is forgotten the id looks free although a worker may still serve it. Look again before
  installing a pack that uses the id; closing this needs a last-seen time on the registration.

Files: `packages/control-api/src/{catalog/packs.ts,service/packs.ts,service/definitions.ts,service/integrations.ts,
domain/versions.ts,store/*,edge/app.ts,edge/events.ts}`, `packages/contracts`, `apps/console`, `deploy/images/Dockerfile`.
No change to the workflow, the worker's code or the package layering is expected.

**Measured** (2026-12-23), from an empty tenant to three admitted jobs. By hand: 12 forms, in an order that has to be right
(the API with its document and five operations, two skills, six agents, three jobs), then three admissions. As a pack: one
form with one field to fill in, a preview, then the same three admissions. The machine's part, from starting the whole
platform with `pnpm demo revenue` to the third admission, took 9 seconds. How long a person takes was not measured.

## Risks
- **The refactored checks** decide what may be saved in the console too. The existing definition tests must pass
  unchanged before anything is added to them.
- **All or nothing includes the webhook.** A tenant without a CRM cannot install revenue without lead qualification. The
  answer for now is smaller packs, not optional parts.
- **An upgrade can stop a run that has waited days for an approval.** The preview says how many; it does not prevent it.

## Not in this plan
Packs from a registry, or signed; packs that depend on packs; optional parts; granting catalog
servers or editing `scopes.json`; installing for many tenants at once; going back to an earlier version by a button;
installing by command line in production (it needs a sign-in for programs).

## Decisions
All accepted as recommended (Luca, 2026-12-23).
1. **Job ids.** (a) An installed job is named `<tenant>-<job>`, so `acme-collections` (**recommended**: small, and the
   same everywhere; the longer id shows in webhook addresses). (b) Make job ids unique per tenant: cleaner, but it
   changes the primary key, schedule ids, webhook addresses, and how callers name a job over A2A.
2. **Who sees a pack.** (a) Every tenant sees every pack, as with `mcp-catalog/` (**recommended**: no deployment per
   tenant; a pack must then hold nothing private to one customer). (b) Listed per tenant in `scopes.json`, as skills are.
3. **Locked parts.** (a) Locked, with settings and detach (**recommended**). (b) Free to edit, and an upgrade then stops
   at each part someone changed.
4. **Runs under way at an upgrade.** (a) Show how many and go ahead (**recommended**: it is what an edit does today). (b)
   Refuse until they end, which a run waiting for an approval can hold up for days.
5. **The first pack.** (a) Revenue (**recommended**: it has a team, skills, a webhook and a schedule). The pattern example
   `pack-desk` borrows two of its agents, so that example would need copies of its own or the revenue pack installed. (b)
   Holidays: one agent, one job and one public API. Quicker, and it proves less.
6. **Agents in `agents/specs`.** Keep the folder for agents an operator deploys to every tenant (**recommended**), or turn
   every example into a pack and retire it later.
7. **Packs from a file.** (a) A zip, besides the packs in git, seen only by the tenant that uploaded it (**recommended**).
   (b) A zip instead of packs in git: one way in, but no pack is then reviewed before it reaches a tenant, and two tenants
   have to be given the same file. (c) Git only.
