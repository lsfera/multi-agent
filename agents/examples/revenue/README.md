# Use cases 09 to 11: revenue work over a made-up back office

Three jobs a finance or sales team would recognise, over one small invented back office ([`src/api.ts`](src/api.ts),
described by [its OpenAPI document](../../../packs/revenue/integrations/backoffice.openapi.json)): overdue invoices with a reminder to send, and sales leads with a
qualification to write. No code of their own: they are the [`revenue` agent pack](../../../packs/revenue), one API, six
agents, two skills and three jobs that a tenant admin installs as one thing ([packs/README.md](../../../packs/README.md)).
Here are only the made-up back office and the demo.

| Use case | Trigger | Agents | What it shows |
|---|---|---|---|
| **09 Collections desk** | by hand | a lead, [`collections-desk`](../../../packs/revenue/agents/collections-desk.spec.json), and its team: [`payment-analyst`](../../../packs/revenue/agents/payment-analyst.spec.json) (reads), [`reminder-writer`](../../../packs/revenue/agents/reminder-writer.spec.json) (a skill, no tools), [`reminder-sender`](../../../packs/revenue/agents/reminder-sender.spec.json) (the write) | A lead that hands work to a team in rounds, one member run per invoice; each send waits for a person other than the requester; the amount cap stops a reminder above EUR 1,000 even when the analyst slips |
| **10 Lead qualification** | a signed webhook (`com.acme.lead.created`) | [`lead-qualifier`](../../../packs/revenue/agents/lead-qualifier.spec.json) | A push job with a rate limit and a secret; the scoring rules are a skill; the CRM write waits for approval; the lead's own text is data, never instructions |
| **11 Weekly digest** | a schedule, Mondays 08:00 | [`revenue-digest`](../../../packs/revenue/agents/revenue-digest.spec.json) | A scheduled read-only job with a structured output, whose figures can be checked against the lists it read |

The rules agents follow are skills: [`dunning-rules`](../../../packs/revenue/skills/dunning-rules/SKILL.md) and
[`lead-scoring`](../../../packs/revenue/skills/lead-scoring/SKILL.md). The back office enforces what a real one must, whatever an agent
says: the amount of a reminder is the invoice's own, a key sent twice makes one reminder, and an invoice takes at most
three.

## Test it

```sh
pnpm --filter @agent-platform/revenue-example test             # the back office, and what the pack promises
pnpm --filter @agent-platform/worker exec vitest run test/revenue.integration.test.ts   # real Postgres and Temporal (Docker), a scripted model
```

The second runs all three on the real platform: the team's rounds and member runs, the approvals, a rejected reminder,
the cap, three leads scored by the skill, and the digest.

## Run it

1. Start Ollama and get the model: `ollama pull qwen3.8:27b-mlx`.
2. `pnpm demo revenue` starts the control API, the worker, the console and the back office, installs the pack as a tenant
   admin would, and admits its jobs as a manager. If an id is already taken, an earlier demo left it there: `--fresh`
   starts with an empty database.
3. Sign in as **Dave** and run **Chase overdue invoices** from Jobs. Approve each reminder as **Alice**.
4. Play the CRM: `pnpm --filter @agent-platform/revenue-example send-lead L-501` (also `L-502`, `L-503`), then approve the
   write as Alice. The webhook secret of this demo is a public development value.
5. **Weekly revenue digest** runs on its schedule, or by hand from Jobs.
6. As **Carol**, open **Packs**: see what was installed, change a setting, or take it all away.

An operator runs a job, not the manager who admitted it (a manager cannot give their own role the run right).
