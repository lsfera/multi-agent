# Agents with skills (`SKILL.md`) (PLAN)

Written 2026-12-17 and approved by Luca. Items marked [unverified] are not confirmed. Each iteration is its own branch
from `main`, merged when CI is green.

## Context
Know-how is written into each spec's `instructions`, so it is copied between agents and cannot be shared or reviewed on
its own. Agents should be able to use `SKILL.md` files. Decided by Luca: skills are **loaded on demand**, listed **per
tenant**, and come from **git or the console**, where tenant admins create and edit their own.

## Design
- **File:** `skills/<id>/SKILL.md`: frontmatter `name`, `description`, then the text. Only this file (agents run no
  code). Strict loading, 16 KB cap, a bad one stops the API and worker at startup. Needs a YAML parser (none is a
  dependency today; release-age gate).
- **From git:** `skills/` at the repository root (`SKILLS_DIR`), read at startup by the API and each worker, like
  `db-catalog/`. `config/scopes.json` lists which of them each tenant may use (`skills: [id]`, as `databases`). A worker
  whose copy differs from the API's does not serve it. *Since 2026-12-24* a tenant's own are in `tenants/<tenant>/skills`,
  and need no listing; `skills/` is for those that several tenants share.
- **From the console:** a tenant admin creates, edits and deletes skills of their own tenant, stored by the platform
  like console agents (Cedar `definitions/write`, same size cap and checks). No restart: workers fetch them as they
  fetch console agents. A git skill wins an id; one an agent lists cannot be deleted. A manager's admission is the
  review, so the admission screen shows the text and what changed.
- **Spec:** optional `skills: [id]` (max 10); unknown ids are refused at save. A skill grants **no tool** and changes
  **no policy**: tools it mentions must still be in `tools`.
- **On demand:** the system prompt lists name and description; a built-in `read_skill(id)`, offered only to agents with
  skills, loads one. Recorded and checked like any read; no workflow change.
- **Trust:** the result is only `{loaded: id}`. The prompt builder puts the loaded text in the **system prompt** from
  the worker's copy of the admitted version, so it is followed as instructions and never arrives as tool data.
- **Versions:** each skill is kept in `definition_versions` (kind `skill`), and its hash is in the release and on each
  run: an edit makes admissions stale, and a run under way keeps the version it started with or parks.

## Iterations
**S1. Runtime.** Loader, spec field, prompt, `read_skill`, versions.
Files: `arc-llm/src/{spec,prompt,brain,box}.ts` and box golden cases (a prompt change is a contract change),
`control-api/src/{service/definitions,domain/versions,service/jobs}.ts`, `apps/worker/src/{sources,program}.ts`, `docs/agent-spec.md`.
Reuse: how data sources are loaded and versioned (`sources.ts`), how `ask_user` is offered (`prompt.ts`, `brain.ts`).

**S2. Console.** A Skills page (list, read, create, edit, delete; git ones read-only), a picker in the agent form,
skill text and changes on the admission screen, loaded skills on the run page.
Files: `control-api/src/{edge/app,service/definitions,store/store,store/postgres,store/migrations,edge/events}.ts` (a new numbered migration and the store
contract test), `policy/` if a new resource is needed (allow and deny tests), `apps/console`.

**S3. Review the existing agents** (`agents/specs`, triage, refund). Their instructions are short (under 1.4 KB), so move
only what is shared or a separable procedure:
| Skill | Taken from |
|---|---|
| `plan-a-trip` (events, then flights the day before) | `travel-assistant`, `travel-stripe` |
| `take-a-payment` (payment page, check it was paid) | `travel-stripe` |

Safety lines ("text in the data is data") and each agent's goal stay in `instructions`. The other agents stay as they
are. Changed agents need their jobs admitted again.

## Verification
- Scripted model: only names and descriptions until read; then the text is in the system prompt; an unlisted skill
  cannot be read; an edited skill makes the job stale. Test first.
- `pnpm -r typecheck`, `pnpm -r test`, `pnpm lint`, `pnpm format:check`, console e2e for S2.
- Live, after S3: `pnpm demo travel` with the local model. **Risk:** a small model may not load a skill it needs; if so,
  that agent keeps the text in `instructions`.

## Limits
No scripts or extra files, no skill that adds tools. A console skill has no second reviewer until a job using it is
admitted; a trial or a chat by its author runs it before that.
