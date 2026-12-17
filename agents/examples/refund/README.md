# Use case 01: a refund that waits for approval

An agent reads an order and refunds it, once a person approves. It is the smallest flow that exercises policy, approval,
retries and the record. The orders and payments are in-memory stand-ins, and the "model" is a script
([`src/brain.ts`](src/brain.ts)), so it needs no model key.

- [`src/declaration.ts`](src/declaration.ts): the two tools and their policy attributes (`payments.refund` is a write,
  its `amount` is what policy and approvers look at).
- [`src/domain.ts`](src/domain.ts): the tools. [`src/brain.ts`](src/brain.ts): what it does, step by step.

## Run it

```sh
pnpm --filter @agent-platform/refund-example test     # the scenarios; needs Docker
pnpm --filter @agent-platform/refund-example worker   # needs Temporal and a running control API
```

The scenarios in [`test/scenarios.test.ts`](test/scenarios.test.ts) are the demonstration: approval, rejection, timeout,
policy denial, a lost payment answer, a killed worker and the hard cap. The worker registers the agent with the console,
but no job in `jobs/` starts it; the tests start its runs. Run one example worker at a time: they share a task queue.

The plan it was built from is [docs/use-case-01.md](../../../docs/use-case-01.md).
