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
| Dave | approver and operator; starts the travel chat |
| Zed | another tenant (`globex`), useful to check isolation |

## The holidays demo, tested: "Demo: holidays test"

It starts the API (in memory, on the devcontainer's Temporal), the console and the generic worker, adds the integration,
admits the job, runs it and prints **PASS** or **FAIL** in the *Test: holidays demo* terminal. It needs Ollama on the
host with the model of [the agent](../tenants/acme/agents/holidays-assistant.spec.json) and internet access. Everything stays
up afterwards, so the result can be looked at in the console and in Temporal's web page. More in
[the demo's page](../agents/examples/holidays/README.md).

## The travel chat: "Demo: travel chat"

It starts the made-up travel API, the API, the console and the generic worker, and sets the chat job up. It needs Ollama
on the host. Then sign in as Dave and open **Chat** ([the demo's page](../agents/examples/travel/README.md)).

## All configurations

| Configuration | What it runs | What it needs |
| --- | --- | --- |
| Demo: API + Console + triage worker | Control API (in-memory), console and triage worker | Temporal (running in the devcontainer) |
| Demo: holidays test | API, console, generic worker and the test of the holidays demo | Temporal, Ollama, internet |
| Demo: travel chat | The travel API, API, console, generic worker and the setup of the chat job | Temporal, Ollama |
| Stand-ins: API + Console + refund worker | The same on Postgres and Temporal, plus a worker | Stand-ins (running in the devcontainer) |
| Control API (demo) | API on port 8787, webhooks on 8788 | Nothing |
| Control API (stand-ins) | The same, on Postgres and Temporal | Stand-ins |
| Control API (demo, runs execute) | The demo API on the devcontainer's Temporal | Temporal |
| Worker: generic | Every agent of `acme`, in `tenants/acme/agents` or made in the console, with tools from the console's API integrations | Temporal, a control API, the spec's model |
| Test: holidays demo | Sets up, runs and checks the holidays demo | The two above |
| Travel API (made up) | The API of the chat demo, on port 8899 | Nothing |
| Worker: generic (travel) | The generic worker, allowed to call an API on this machine | As Worker: generic |
| Set up: travel chat demo | Adds the travel API and admits the chat job | A control API, a worker, the travel API |
| Console | Vite on port 5173 and a Chrome debug session | A running control API |
| User manual | The manual's pages on port 5175, made again at each request; the console's **User manual** leads there. Every configuration with the console starts it too | Nothing |
| Worker: refund | Use case 01 worker, scripted (no model calls) | Temporal and a control API |
| Worker: triage | Use case 02 worker, calls a model when a run executes | Temporal and a control API; `.env` for real model calls |
| Test: current file | Vitest on the open test file | Docker for tests that start real services; some download Temporal's test server |

## Things that may surprise you

- **The console starts without sample data.** The in-memory store seeds sample agents, runs and a `payments.refund`
  approval only with `SAMPLE_DATA=on` (the browser tests set it); that approval has no run behind it. `pnpm demo
  <name>` sets up a real demo instead, kept in its own database (`platform_demo`).
- **Starting a worker does not create a run.** It registers its agent with the control API (tenant `acme`, or `TENANT`), so admitted jobs for that agent can be run by hand. In demo mode the run is only recorded as requested; to see it execute, use the stand-ins mode with that agent's worker.
- **Running the daily triage job by hand:** sign in as Mia and admit it, granting run to a role, then run it as a user with that role.
- **Run one worker per tenant while you debug.** Each tenant's runs go on the queue `<TASK_QUEUE>.<tenant>` (`agent-runs.acme`), and every worker of that tenant takes steps from it, so a breakpoint in one is missed whenever another takes the step.
- **An in-memory API on Temporal removes job schedules** it has not admitted, including ones a stand-ins session left. That
  API creates them again, not paused, when it next starts.
- **Port already in use:** stop the earlier session first. The console will not move to another port.

## Triage worker settings

Create `.env` in the repository root. It is gitignored; never commit it.

```
ANTHROPIC_API_KEY=your-key
```

Live calls cost money. `MODEL_MODE` (`live`, `record`, `replay`), `MODEL_PROVIDER` and the OpenAI-compatible settings are described at the top of `agents/examples/triage/src/program.ts`.

## Useful pages

- Temporal UI: http://localhost:8233
