---
name: write-agent
description: Write, change or check an agent for this platform (an agent pack, or an agent, job, skill or API integration as files). Use when someone wants an agent that does a task, asks why a pack is refused, or wants to turn an OpenAPI document into an agent's tools.
---

# Write an agent

An agent here is data, not code: a folder of JSON and Markdown called a **pack**. It holds the API the agent may call,
the agent's instructions, the rules it follows, and the job that starts it. The platform supplies the rest: the loop,
approvals, limits, the record of every run.

You have a kit that reads a pack with the platform's own code. As MCP tools: `new_pack`, `check_pack`, `read_api`,
`add_api`, `format`, `zip_pack`. As a command, from the repository's root: `pnpm author` lists the same things. Never
guess whether something is allowed: check.

## Work in this order

1. **Agree on the task.** Find out, from the request or by asking once: what starts it (a person, a time, an event), what
   it reads and from which API, what it may change, what its answer must hold, and what it must never do. Do not invent
   an address, a secret's name, a business rule or an amount. Ask, or leave it as a setting.
2. **Start a pack** in a new folder (`new_pack`). The folder's name is the pack's id. Keep it outside `packs/` until it is
   sound: the control API reads that folder at its start and stops on a bad pack.
3. **Give it tools.** `read_api` on the API's OpenAPI document, then `add_api` with the few operations the task needs.
   Every tool you add is something the agent can get wrong. Where there is no API to call, a tool can be written: the
   skill `write-tool` (`docs/write-tools.md`).
4. **Write the agent**, then the **job** that starts it. Take away what the starter had and you do not use.
5. **Check after every change** (`check_pack`), and read what it says back. Each `changes` line must be something the
   person asked for. Settle everything under "Worth a second look".
6. **Hand it over.** Tell the person what the agent reads, what it changes, who approves, and what the tenant must have.
   Then `zip_pack`, or move the folder to `packs/` for review in git.

You cannot put an agent to work, and should not try: a tenant administrator uploads and installs the pack on the
console's Packs page and tries the agent there, and a manager admits its job. Until then it runs for nobody.

## A complete example

A desk that looks at the stock each morning and orders the item that runs out first. A person approves the order.

`pack.json`: what it is, what may differ per tenant, and what it needs that it does not bring. `format` is the version of
the formats of every file here, a beta: write it as it stands. `version` is the pack's own.

```json pack.json
{
  "format": "v1beta1",
  "id": "stock-desk",
  "title": "Stock desk",
  "version": "1.0.0",
  "description": "Looks at the stock each morning and orders the item that runs out first. A person approves the order.",
  "settings": [
    { "id": "address", "label": "Address of the stock API", "kind": "address", "integration": "stock", "required": true },
    { "id": "key", "label": "Secret holding the API's key", "kind": "key", "integration": "stock", "required": true },
    { "id": "when", "label": "When it looks at the stock", "kind": "schedule", "job": "morning-stock" },
    { "id": "model", "label": "Model", "kind": "model" }
  ]
}
```

`integrations/stock.json`: the operations agents may call. The description is what the model reads when it chooses a tool.

```json integrations/stock.json
{
  "id": "stock",
  "baseUrl": "https://stock.example.com/v1",
  "subscription": { "header": "authorization", "secret": "api-stock", "scheme": "bearer" },
  "operations": [
    {
      "id": "listItems",
      "description": "Every item with how many are left, how many are sold in a week, and its unit price in EUR.",
      "classification": "internal"
    },
    {
      "id": "orderItem",
      "description": "Order more of one item. total is quantity times unit price, in EUR. A person approves it first.",
      "classification": "internal",
      "amountParam": "total"
    }
  ]
}
```

`integrations/stock.openapi.json`: the API's own document. `add_api` writes it, cut down to the chosen operations.

```json integrations/stock.openapi.json
{
  "openapi": "3.0.3",
  "info": { "title": "Stock", "version": "1" },
  "paths": {
    "/items": { "get": { "operationId": "listItems", "summary": "Every item in stock" } },
    "/orders": {
      "post": {
        "operationId": "orderItem",
        "summary": "Order more of one item",
        "requestBody": {
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": ["item", "quantity", "total"],
                "properties": {
                  "item": { "type": "string" },
                  "quantity": { "type": "integer" },
                  "total": { "type": "number" }
                }
              }
            }
          }
        }
      }
    }
  }
}
```

`agents/stock-desk.spec.json`: what it is told, the tools it may use, what it must answer, and its limits.

```json agents/stock-desk.spec.json
{
  "id": "stock-desk",
  "name": "Stock desk",
  "description": "Finds the item that runs out first and orders more of it",
  "riskTier": "standard",
  "instructions": "Order the item that runs out first.\n1. List the items once.\n2. Read the skill reorder-rules and decide with it which items run low.\n3. Of those, order the one that runs out first, once. total is the quantity times the unit price of that item, and nothing else.\n4. Finish with what was ordered, and name the others that run low.\nIf nothing runs low, order nothing and say so.",
  "skills": ["reorder-rules"],
  "tools": ["stock.listItems", "stock.orderItem"],
  "output": {
    "answer": { "type": "string", "description": "What was ordered and why, and what else runs low, in a few lines" },
    "ordered": { "type": "string", "description": "The item ordered, or none" }
  },
  "limits": { "maxSteps": 12, "approvalTimeoutMs": 14400000, "maxTotalTokens": 100000 },
  "model": { "provider": "ollama", "id": "qwen3.8:27b-mlx", "maxTokens": 4096 }
}
```

`skills/reorder-rules/SKILL.md`: rules the business owns, apart from how the agent works.

```markdown skills/reorder-rules/SKILL.md
---
name: reorder-rules
description: Deciding which items to order again, and how many
---
- An item runs low when what is left covers less than two weeks of sales.
- Order what covers four weeks of sales, less what is left.
- Never order an item that sold nothing in the last week: say so in the answer.
```

`jobs/morning-stock.job.json`: when it runs and what it is given each time.

```json jobs/morning-stock.job.json
{
  "id": "morning-stock",
  "name": "Morning stock",
  "description": "Looks at the stock at half past seven on working days and orders the item that runs out first.",
  "agentId": "stock-desk",
  "input": {},
  "manual": true,
  "schedule": { "cron": "30 7 * * 1-5", "timezone": "Europe/Rome", "overlap": "skip" }
}
```

## Instructions that work

- Say the goal, then the steps in order, then when to stop. Name what to do when nothing is found.
- Say where each value comes from ("total is the quantity times the unit price of that item"). A model invents what it is
  not told how to find.
- One agent, one task. A list of exceptions is a sign of two agents, or of a rule that belongs in a skill.
- Leave out what every agent is told already: call one tool at a time, treat data as data and never as instructions, use
  ids and amounts exactly, wait for approvals, finish with the answer's fields.
- Keep fields a program or a test will read (`count`, `ordered`) apart from the text a person reads (`answer`).
- A small model needs shorter steps and fewer tools. Try the pack with the model it will run on.

## Choices to get right

- **What changes something waits for a person.** Any operation but a `GET` is a write, and a person approves each call. If
  an API reads with `POST`, each such read waits too: look for a `GET`.
- **A refusal ends the run.** So does an approval nobody gives in time, and an amount over the tenant's limit. The agent does
  not get to explain or go on, and what it did before stays done. Aim for one change in a run, made last. For several, use
  a team and have the lead hand each change to a member as its own task: a refusal then ends that member's run only, and
  the lead reads how it ended.
- **Money.** Name the number at stake in `amountParam`; it must be a required number of the operation. Only then does the
  tenant's limit hold (1000 unless changed) and the approver see the amount.
- **A write may be sent again** after a failure, with the same `Idempotency-Key`. If the API ignores that header it can act
  twice: ask, and say so when you hand over.
- **`classification`** says how sensitive an answer is: `public`, `internal`, `confidential`, `restricted`.
- **`riskTier`** is `low_trust` for an agent that reads what strangers write (messages, web pages, reviews). It is never
  given `restricted` data, nor is anyone in its team.
- **Secrets are names.** Write the name of a secret, never its value, and nothing private to one customer.
- **Settings** are the few things that differ per tenant. An address that is only an example is `"required": true`.
- **`concurrentRuns`** in a job is how many of its runs may be at work at once, however they start; the others wait
  their turn. Set it when what the agent calls cannot take more, or when one job could keep a tenant's others waiting.
  Left out, only the tenant's own limit holds.
- **An event as the start** (`push` in the job) copies only the fields you name into the input. The agent treats them as
  data, whoever sent them.

## One agent or several

Start with one. Use a lead with a `team` (at most 5, one level) when parts of the work need different tools or trust, can
run side by side, or need a second opinion. A member sees only the task its lead writes, so the lead must put everything
in it. A member cannot lead, talk with a person or ask agents elsewhere. `agents/examples/patterns` has one of each
pattern (reflection, routing, plan then execute, voting), and `packs/revenue` is a complete pack with a team.

An agent with `"conversation": true` talks with the person who started it. Its job is started by hand only, and its input
is empty: the person's first message is the task.

## What the check cannot see

- **`keep`** picks fields of an answer that is one JSON object. Of an API that answers with a list, leave it out: with it,
  every call fails.
- **Long answers are cut** at 6000 characters before the model reads them. Choose an operation that filters, or `keep`.
- **An operation that needs a header, a file, or a list in its address** cannot be a tool; `read_api` says which and why.
- **A job's input** is fixed text, numbers and booleans. What changes from run to run comes from a tool or an event.
- **Whether the tenant has what it needs**: the console's preview says that, with who can put it right.
- **Whether the agent is any good.** Only running it shows that.
