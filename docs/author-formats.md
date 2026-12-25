# The formats an author writes: `v1beta1`

An agent's author writes five kinds of file: the pack, agents, jobs, skills and APIs ([packs/README.md](../packs/README.md)).
Their formats have one version together, because a pack is read whole. It is **`v1beta1`, a beta**: safe to build on, and
it may still change under the rules below.

`pack.json` says it, once for every file in the folder:

```json
{ "format": "v1beta1", "id": "stock-desk", "title": "Stock desk", "version": "1.0.0", "description": "..." }
```

`format` is how the files are written. `version` is the pack's own, for people.

- A pack that names no format is refused, and told the line to add. One that names another format is told only that, since
  what is right in another version would look like a mistake in every file. As with any mistake in `packs/`, the control
  API does not start until it is put right: **add the line to your own packs before you upgrade.**
- The format is not part of what a pack *is*: it is not in its hash. Naming it changed no installed pack and no
  admission.
- Files outside a pack (`tenants/`, `agents/specs`, `skills`) and what the console sends name no format. The platform reads
  them in the newest one, so a deployment that keeps its own changes them together with the platform.

## Published

| Part | Schema |
| --- | --- |
| `pack.json` | [pack.v1beta1.schema.json](../contracts/schema/pack.v1beta1.schema.json) |
| `agents/<id>.spec.json` | [agent.v1beta1.schema.json](../contracts/schema/agent.v1beta1.schema.json) |
| `jobs/<id>.job.json` | [job.v1beta1.schema.json](../contracts/schema/job.v1beta1.schema.json) |
| `integrations/<id>.json` | [api.v1beta1.schema.json](../contracts/schema/api.v1beta1.schema.json) |
| `skills/<id>/SKILL.md` | Markdown: `pnpm author format skill` says what it holds |

They are made from the schemas the platform reads with. They give the shape only: further limits (25 steps, 20 tools) and
how the parts fit together are known to `pnpm author check`.

## What the beta promises

- **Within `v1beta1`, a pack that is right stays right and means the same.** The formats only gain what may be left out:
  an optional field, one more accepted word, a wider limit.
- **Anything else is a new version**, `v1beta2`: a field that goes, changes its name or its meaning, or becomes required,
  and a limit that gets tighter.
- **One exception: safety.** A rule that turns out to let an agent do harm is tightened at once, in the version there is,
  and the release says so.
- **No promise of how long an old version is read.** That is what "beta" means here. The release that stops reading one
  says how to change the files. Packs already installed are kept as the platform's own data, not as files, and moving
  them is the platform's work.

What it needs is not covered: a tenant's secrets, addresses and settings are not part of a format, and neither are the
HTTP API and the wire contracts (`envelope.v1`, `box.v1`).

## Changing a format

The tests of `apps/author` hold the platform to this:

- the published schemas must equal what the platform reads, so every change shows in review as a change of those files
  (`pnpm --filter @agent-platform/author test -u` writes them again);
- the packs in [contracts/conformance/pack.v1beta1](../contracts/conformance/pack.v1beta1) must still read, with the same
  hash. They use every field, with most numbers at their limits. **Such a pack is never edited.** A new field gets a new
  pack beside it, and a test fails until it has one.

They do not see everything: a tighter limit on a length or a count, or a field that keeps its shape and changes its meaning, is for
the reviewer to notice.

A new version is a change of `PACK_FORMAT` (`packages/control-api/src/domain/packs.ts`), its own schemas and packs, and a
decision whether the one before is still read.

## Before `v1`

[lean] The word "beta" goes when packs written outside this repository have been through at least one upgrade of the
platform unchanged, and an agent written with the kit has run on a live model for a real user. Neither has happened.
