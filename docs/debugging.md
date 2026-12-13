| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |# Running and debugging in VS Code
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |The configurations are in `.vscode/launch.json`. Breakpoints work in the TypeScript sources; there is no build step.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## Before the first run
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |1. Open the repository in the devcontainer ("Dev Containers: Reopen in Container"). It installs the tools and dependencies and starts Postgres, Temporal and the other local stand-ins.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |2. Open **Run and Debug** (Ctrl+Shift+D, or Cmd+Shift+D on macOS), pick a configuration and press **F5**.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## Start here: "Demo: API + Console + triage worker"
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |Needs only the devcontainer (the worker connects to its Temporal). Data lives in memory and resets on every restart.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |The console opens in Chrome at http://localhost:5173. Sign in by picking a user; there are no passwords.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || User | Role |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || --- | --- |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Alice | approver |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Bob | operator |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Mia | manager (admits jobs) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Carol | tenant admin |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Dave | approver and operator |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Zed | another tenant (`globex`), useful to check isolation |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## All configurations
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Configuration | What it runs | What it needs |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || --- | --- | --- |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Demo: API + Console | Control API (in-memory) and console | Nothing |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Stand-ins: API + Console + refund worker | The same on Postgres and Temporal, plus a worker | Stand-ins (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Control API (demo) | API on port 8787, webhooks on 8788 | Nothing |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Control API (stand-ins) | The same, on Postgres and Temporal | Stand-ins |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Console | Vite on port 5173 and a Chrome debug session | A running control API |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Worker: refund | Use case 01 worker, scripted (no model calls) | Temporal and a control API |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Worker: triage | Use case 02 worker, calls a model | Temporal, a control API and `.env` |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) || Test: current file | Vitest on the open test file | Some tests need Temporal |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## Things that may surprise you
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- **The stand-ins console starts without demo data.** Demo data is seeded only in the in-memory store.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- **Starting a worker does not create a run.** It registers its agent with the control API (tenant `acme`, or `TENANT`), so admitted jobs for that agent can be run by hand. In demo mode the run is only recorded as requested; to see it execute, use the stand-ins mode with that agent's worker.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- **The daily triage job needs the triage worker.** Sign in as Mia and admit it, granting run to a role, then run it as a user with that role.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- **Run one worker at a time.** Both examples listen on the same task queue.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- **Port already in use:** stop the earlier session first. The console will not move to another port.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## Triage worker settings
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |Create `.env` in the repository root. It is gitignored; never commit it.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |```
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |ANTHROPIC_API_KEY=your-key
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |```
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |Live calls cost money. `MODEL_MODE` (`live`, `record`, `replay`), `MODEL_PROVIDER` and the OpenAI-compatible settings are described at the top of `agents/examples/triage/src/program.ts`.
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |## Useful pages
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |- Temporal UI: http://localhost:8233
