# Agent packs

An agent and all it needs, reviewed as one folder and installed by a tenant admin as one thing. None ships yet. Today a
pack can be listed and previewed (`GET /api/packs`, `POST /api/packs/<id>/plan`); installing is the next step of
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
- An installed job is named `<tenant>-<job>`, because job ids are unique across tenants.
