# Agent packs

An agent and all it needs, reviewed as one folder and installed by a tenant admin as one thing. One ships:
[`revenue`](revenue/pack.json), use cases 09 to 11 ([its README](../agents/examples/revenue/README.md)). A pack is
previewed (`POST /api/packs/<id>/plan`), then installed whole or not at all, exactly as previewed: on the console's Packs
page, or through the API. An upgrade, other settings and a removal are previewed and done the same way. The design is in
[docs/agent-packs-plan.md](../docs/agent-packs-plan.md).

```
packs/<id>/
  pack.json                        format, id (the folder's name), title, version, description, settings, requires
  integrations/<id>.json           an API integration as the console sends one, without its document
  integrations/<id>.openapi.json   its OpenAPI document
  agents/<id>.spec.json            docs/agent-spec.md
  skills/<id>/SKILL.md             as in skills/
  jobs/<id>.job.json               docs/jobs.md, without `tenant` and `team`
```

- **Read strictly when the API starts.** A field or file it does not know, or an agent that names something the pack
  neither brings nor requires, stops the API. Every problem is listed at once. [`revenue`](revenue) is a
  complete example, and `packages/testing/packs` holds two that use everything a pack can say.
- **`format`** is the version of all these files' formats, `v1beta1`: a beta, whose rules are in
  [docs/author-formats.md](../docs/author-formats.md). A pack without it, or with another, is refused.
- **No secrets.** A pack names a secret; its value is never here. Every tenant sees every pack, so nothing in one may be
  private to a customer.
- **`requires`** is what its agents use and it does not bring: `servers` and `databases` (each with the tools used),
  `peers`, and `tools` of an API integration the tenant already has.
- **`settings`** is what a tenant may choose. Each has an `id`, a `label` and a `kind`: `address` or `key` (with
  `integration`), `model` (of every agent), `schedule` or `hook_secret` (with `job`), `input` (with `job` and `field`).
  What the part's file says is the default, unless the setting is `"required": true`.
- **A folder can also travel as a zip** (`POST /api/packs`, at most 1 MiB): a tenant admin uploads a pack that is not in
  git, and only that tenant sees it. It is held to the same rules, and the same folder is the same pack either way.
- **An installed pack's parts are locked:** they cannot be changed or deleted by hand. `POST /api/packs/<id>/detach` makes
  them ordinary console definitions, and there are then no more upgrades.
- **Any change to the folder is an upgrade** for the tenants that have it, each when its admin chooses. Raise `version` with
  it: that is what people read. A part that stays the same is left alone; a job that uses a changed one waits for a
  manager again, and its runs under way stop.
- **Removing it** (`POST /api/packs/<id>/remove`) takes every part away, unless something else uses one of them.
- An installed job is named `<tenant>-<job>`, because job ids are unique across tenants.

## Writing one

The author's kit does the mechanical part, by hand or through an AI assistant: `pnpm author new <folder>` starts one
that runs, `pnpm author check <folder>` reads it as the API will
([docs/write-agents-with-ai.md](../docs/write-agents-with-ai.md)).

1. **Make it work by hand first**, in the console of a development platform: the API, the skills, the agents, the job. Try
   the agents there, and run the job.
2. **Write the folder.** Each part is what the console or a file in git already says: an agent as in `agents/specs`, a
   skill as in `skills`, a job as in `jobs` without its `tenant`. An API is the address, the operations the agents may
   call (each with a description and a sensitivity, and `amountParam` for one that moves money) and its OpenAPI document.
3. **Choose ids that will not clash.** An API, a skill or an agent has the same id in every tenant that installs the pack,
   and an id already in use blocks the install. An agent that leaves `agents/specs` for a pack stays on the list of those
   workers registered: once no worker serves it, a tenant admin forgets it on the Agents page (and looks again 15
   seconds later, as a worker that still serves it brings it back).
4. **Declare as settings only what must differ per tenant**, and make those with no sensible default `required`: an
   address nearly always is. What is not a setting cannot be changed without detaching the pack.
5. **Say what it needs under `requires`.** What only `config/scopes.json` can give (the host a key may go to, a webhook's
   secret, an A2A client) is not declared: the preview works it out and shows the line to add.
6. **Check it.** `pnpm author check packs/<id>` lists every problem at once, or says what the pack does and needs.
7. **Try it as a file before it is reviewed:** zip the folder (`pnpm author zip <folder>`) and upload it on the Packs
   page of a development platform. Preview, install, admit its jobs, run them, then remove it. The same folder is the
   same pack once it is in git, and the one in git is then the one offered.
8. **Keep it small.** A pack is installed whole. If a tenant could want one job without the others, make two packs.
