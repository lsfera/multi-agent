# Skills for more than one tenant

One folder per skill, `skills/<id>/SKILL.md`: front matter with `name` (the folder's name) and `description`, then the
text. A tenant gets one by being listed for it under `skills` in `config/scopes.json`, and an agent names it in its spec's
`skills`. The text is followed as the operator's instructions, so review it as you would instructions. None yet: the
examples' are in [`tenants/acme/skills`](../tenants/acme/skills), where what is one tenant's own goes, listed nowhere.

A tenant admin can also write skills of their own tenant in the console; one in git wins its id. See `docs/agent-spec.md`.
