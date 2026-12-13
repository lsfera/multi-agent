# Running and debugging in VS Code

The configurations are in `.vscode/launch.json`. Breakpoints work in the TypeScript sources; there is no build step.

## Before the first run

1. Open the repository in the devcontainer ("Dev Containers: Reopen in Container"). It installs the tools and dependencies and starts Postgres, Temporal and the other local stand-ins.
2. Open **Run and Debug** (Ctrl+Shift+D, or Cmd+Shift+D on macOS), pick a configuration and press **F5**.

## Start here: "Demo: API + Console + triage worker"

Needs only the devcontainer (the worker connects to its Temporal). Data lives in memory and resets on every restart.

The console opens in Chrome at http://localhost:5173. Sign in by picking a user; there are no passwords.

| User | Role |
| --- | --- |
| Alice | approver |
| Bob | operator |
| Mia | manager (admits jobs) |
| Carol | tenant admin |
| Dave | approver and operator |
| Zed | another tenant (`globex`), useful to check isolation |

## All configurations

| Configuration | What it runs | What it needs |
| --- | --- | --- |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Stand-ins: API + Console + refund worker | The same on Postgres and Temporal, plus a worker | Stand-ins (running in the devcontainer) |
| Control API (demo) | API on port 8787, webhooks on 8788 | Nothing |
| Control API (stand-ins) | The same, on Postgres and Temporal | Stand-ins |
| Console | Vite on port 5173 and a Chrome debug session | A running control API |
| Worker: refund | Use case 01 worker, scripted (no model calls) | Temporal and a control API |
| Worker: triage | Use case 02 worker, calls a model when a run executes | Temporal and a control API; `.env` for real model calls |
| Test: current file | Vitest on the open test file | Some tests need Temporal |

## Things that may surprise you

- **The stand-ins console starts without demo data.** Demo data is seeded only in the in-memory store.
- **Starting a worker does not create a run.** It registers its agent with the control API (tenant `acme`, or `TENANT`), so admitted jobs for that agent can be run by hand. In demo mode the run is only recorded as requested; to see it execute, use the stand-ins mode with that agent's worker.
- **Running the daily triage job by hand:** sign in as Mia and admit it, granting run to a role, then run it as a user with that role.
- **Run one worker at a time.** Both examples listen on the same task queue.
- **Port already in use:** stop the earlier session first. The console will not move to another port.

## Triage worker settings

Create `.env` in the repository root. It is gitignored; never commit it.

```
ANTHROPIC_API_KEY=your-key
```

Live calls cost money. `MODEL_MODE` (`live`, `record`, `replay`), `MODEL_PROVIDER` and the OpenAI-compatible settings are described at the top of `agents/examples/triage/src/program.ts`.

## Useful pages

- Temporal UI: http://localhost:8233
