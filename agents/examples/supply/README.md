# Use case 07: two platforms reorder stock over A2A (DRAFT)

```
platform A (shop)                                        platform B (purchasing)
order-desk ──A2A──> stock-keeper ──────────A2A────────> buyer ──> purchase order (approval here)
```

A customer orders 40 bike lights. The order desk asks the stock keeper, a job of its own platform that may be called
over A2A. 15 are in the warehouse, so the stock keeper asks the buyer on the other platform for 25. The buyer reads the
skill `reorder-rules`, orders 3 packs of 10 for EUR 240, and that write waits for an approver of platform B. An order
of 200 would cost EUR 1,520, above the cap of platform B, and is refused by policy.

Everything is made up: the products, the supplier and the API (`src/api.ts`). No code is written per scenario: each
platform has agent specs, jobs, a `scopes.json` and a setup (`demo.json`), and platform A two peers.

## Run it
Needs the devcontainer's Temporal and Postgres, and the local model the specs name (Ollama).

```
pnpm demo supply [--fresh] [--memory]
```

| | platform A | platform B |
|---|---|---|
| console | http://localhost:5173 | http://localhost:5174 |
| control API | 8787 | 8797 |
| hook port (A2A) | 8788 | 8798 |
| database | `platform_supply_a` | `platform_supply_b` |

On A, sign in as Bob and run "A customer orders 40 bike lights" from Jobs. On B, sign in as Alice and approve the
purchase order. A's run page then shows what was asked of its peer and what came back. The tokens the platforms call
each other with are made anew at each start.

The test `apps/worker/test/supply.integration.test.ts` runs these same files on both platforms, with a scripted model.
