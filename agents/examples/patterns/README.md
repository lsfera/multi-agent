# Use cases 12 to 15: four agent patterns, one example each

Reflection, routing, plan-then-execute and voting, built the same way as the other examples: agent specs and jobs, no
code. They read the made-up back office of [`revenue`](../revenue/README.md) (`pnpm demo patterns` starts it) and have no
writes, so nothing here waits for an approval. The tenant has it as an API of its own, `office`, and two agents are copies
of the revenue pack's under other ids: an agent in git that used the pack's parts would keep the pack from being removed. The grouping of every example by pattern is in
[`docs/example-patterns.md`](../../../docs/example-patterns.md).

| Use case | Pattern | Agents | What it shows |
|---|---|---|---|
| **12 Reply review** (`reply-review`) | Reflection | lead [`reply-desk`](../../specs/reply-desk.spec.json); team [`reply-drafter`](../../specs/reply-drafter.spec.json), [`reply-critic`](../../specs/reply-critic.spec.json) | A draft is judged by another agent against the same skill (`customer-replies`) and redrafted with the critic's problems, at most twice; if it never passes, the output says `approved: false` and a person writes it |
| **13 Front desk** (`front-desk`) | Routing | lead [`front-desk`](../../specs/front-desk.spec.json); team [`billing-helper`](../../specs/billing-helper.spec.json), [`sales-helper`](../../specs/sales-helper.spec.json) | One specialist per request, each with its own tool; a request nobody handles goes to nobody (`routedTo: none`) |
| **14 Management pack** (`management-pack`) | Plan then execute | lead [`pack-desk`](../../specs/pack-desk.spec.json); team [`pack-planner`](../../specs/pack-planner.spec.json) (no tools), [`overdue-analyst`](../../specs/overdue-analyst.spec.json), [`weekly-digest`](../../specs/weekly-digest.spec.json) | The plan is its own round; the lead checks it against its team and runs the steps one at a time, in order. A step for someone off the list (the sender) is left out and said so |
| **15 Credit panel** (`credit-panel`) | Voting | lead [`panel-desk`](../../specs/panel-desk.spec.json); team [`credit-assessor`](../../specs/credit-assessor.spec.json) | Three runs of one assessor, alone, on the same question; the majority wins, a tie is `needs a human` |

The jobs are in [`jobs/`](../../../jobs): `reply-review`, `front-desk`, `management-pack`, `credit-panel`, all by hand.

## Run it

`pnpm demo patterns`, then sign in as Mia (manager) to admit the four jobs and as an operator (Bob or Dave) to run them.
The demo needs a model that follows instructions (Ollama, as the other demos).

## Tests

- `pnpm --filter @agent-platform/patterns-example test` checks the specs (teams, tools, outputs).
- [`apps/worker/test/patterns.integration.test.ts`](../../../apps/worker/test/patterns.integration.test.ts) runs all four
  on real Postgres and Temporal with a scripted model: a redraft that carries the critic's problems and a stubborn
  drafter that stops at three drafts; each request routed to one helper, or none; the plan run in order and a rogue step
  dropped, with no reminder sent; three votes, a 2 to 1 split and a tie. [Unverified] with a real model: the scripted one
  proves the platform's mechanics, not how well a model follows these instructions.
