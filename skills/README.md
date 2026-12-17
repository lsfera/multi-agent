# Skills

One folder per skill, `skills/<id>/SKILL.md`: front matter with `name` (the folder's name) and `description`, then the
text. A tenant gets a skill listed under `skills` in `config/scopes.json`, and an agent names it in its spec's `skills`.
The text is followed as the operator's instructions, so review it as you would instructions. A tenant admin can also
write skills of their own tenant in the console; one here wins its id. See `docs/agent-spec.md`.
