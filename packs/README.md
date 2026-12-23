# Agent packs

An agent and all it needs, reviewed as one folder and installed by a tenant admin as one thing. None ships yet. A pack is
previewed (`POST /api/packs/<id>/plan`), then installed whole or not at all, exactly as previewed: on the console's Packs
page, or through the API. An upgrade, other settings and a removal are previewed and done the same way. The design is in
[docs/agent-packs-plan.md](../docs/agent-packs-plan.md).

```
packs/<id>/
  pack.json                        id (the folder's name), title, version, description, settings, requires
  integrations/<id>.json           an API integration as the console sends one, without its document
  integrations/<id>.openapi.json   its OpenAPI document
  agents/<id>.spec.json            docs/agent-spec.md
  skills/<id>/SKILL.md             as in skills/
  jobs/<id>.job.json               docs/jobs.md, without `tenant` and `team`
```

- **Read strictly when the API starts.** A field or file it does not know, or an agent that names something the pack
  neither brings nor requires, stops the API. Every problem is listed at once. `packages/testing/packs` holds two
  complete examples.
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
