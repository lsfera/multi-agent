# What belongs to one tenant

A folder for each tenant, named as in `config/scopes.json`. What is in it is that tenant's alone: its worker serves the
agents, only its people see the jobs, and only its agents can be given the skills.

```
tenants/<tenant>/agents/<id>.spec.json     agents (docs/agent-spec.md)
tenants/<tenant>/jobs/<id>.job.json        jobs, whose `tenant` is this one (docs/jobs.md)
tenants/<tenant>/skills/<id>/SKILL.md      skills, not listed in scopes.json (docs/agent-spec.md)
```

Every part may be missing. What more than one tenant uses is in [`agents/specs`](../agents/specs) (agents, for all) and
[`skills`](../skills) (for the tenants listed for them). A tenant cannot have an agent or a skill under the id of a common
one, and a job's id is taken once for all tenants.

`acme` is the made-up company of the examples (`agents/examples`): all of its agents, jobs and skills are here.

A release can be made for some tenants only, with nothing of the others' in it: `docs/hosts.md`, "Content of your own".
