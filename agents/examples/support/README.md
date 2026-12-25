# Use case 06: company rules as skills

Support works from rules that are in no database: who gets a refund, what happens when a card fails, how extra seats are
sold. They are [skills](../../../tenants/acme/skills), written once and shared by two agents. An agent reads only the one the ticket
in front of it needs. The rules and the shop data are invented.

| Agent | Does | Skills it may read |
|---|---|---|
| [`support-advisor`](../../../tenants/acme/agents/support-advisor.spec.json) | tells a colleague what applies | refunds, failed-payments, licence-seats |
| [`support-reply`](../../../tenants/acme/agents/support-reply.spec.json) | drafts the reply to the customer | the same three, and customer-replies |

Both only read the shop database, and are `low_trust` because a customer wrote the ticket. This folder only tests them.

```sh
pnpm --filter @agent-platform/support-example test
```

## Run it

1. Seed the shop data ([docs/database.md](../../../docs/database.md#try-it-with-the-invented-shop-data)). It uses a
   local Ollama model, so no model key.
2. Start **Stand-ins: API + Console + generic worker (shop database)** in VS Code.
3. In **Keys**, as Carol, bind `db.shop.url` at tenant level to `db-acme-staff`.
4. In **Jobs**, as Mia, admit **Advice: Ada's ticket** and **Reply: Ben's ticket**, then run them.
5. Open each run: `read_skill` shows which rule the agent chose, and the answer quotes it.

Edit a `SKILL.md`, restart the API and the worker, and both jobs are stale until Mia admits them again.
