# Demo: ask a public API a question, as a job

A tenant administrator turns a real public API into an agent tool, a manager admits a job, and a local model answers the
job's question from what the API returns. Nothing here is code you have to write: the integration is made in the console,
and the agent and the job are two JSON files.

- **API:** [Nager.Date](https://nagerholidays.com) public holidays, community version. No key, no account.
- **Question** (in [`tenants/acme/jobs/holidays-italy.job.json`](../../../tenants/acme/jobs/holidays-italy.job.json)): which public holidays does
  Italy have from July to December 2027?
- **Agent** (in [`tenants/acme/agents/holidays-assistant.spec.json`](../../../tenants/acme/agents/holidays-assistant.spec.json)): its
  instructions in plain English, the one tool it may call, what it must answer, and its model.
- **Model:** [Ollama](https://ollama.com) on your machine.

## Required steps

1. On your machine, start Ollama and get the model: `ollama pull qwen3.8:27b-mlx`.
2. Open this repository in the dev container.
3. Stop any control API, console or worker you started earlier.
4. In VS Code, open **Run and Debug**, pick **Demo: holidays test** and press **F5**.
5. Read **PASS** or **FAIL** in the *Test: holidays demo* terminal.

The test adds the integration ([`demo.json`](demo.json)), admits the job's release, runs it and compares the answer with
the `test` in the [job file](../../../tenants/acme/jobs/holidays-italy.job.json). It needs internet access. With the control API and the worker already running,
`pnpm --filter @agent-platform/worker demo-test` runs the test alone.

The rest of this page does the same by hand, to see each role do its part.

## Before you start

- Ollama is running on the host with a model that supports tools. These steps use `qwen3.8:27b-mlx`.
- Temporal is reachable. The dev container sets `TEMPORAL_ADDRESS`; elsewhere run `mise run up` and
  `export TEMPORAL_ADDRESS=localhost:7233`.
- Stop other example workers. They poll the same task queue and would take this job without knowing its agent.

All commands run from the repository root.

## 1. Start the control API and the console

```sh
# terminal 1
pnpm --filter @agent-platform/control-api dev
# terminal 2
pnpm --filter @agent-platform/console dev
```

The console is at <http://localhost:5173>.

## 2. Add the integration (tenant administrator)

1. In your browser, save <https://nagerholidays.com/openapi/community-v4.json>.
2. Sign in to the console as **Carol** and open **APIs**, then **New API integration**.
3. **Import:** choose the file and click **Read document**. Set the name to `holidays` (the agent's tool is named after
   it) and the base URL to `https://nagerholidays.com`.
4. **Operations:** tick only `get_api_v4_Holidays_countryCode_year`.
5. **Describe:** use this description, and set the sensitivity to `public`:
   `Public holidays of one country in one year. countryCode is ISO 3166-1 alpha-2, for example IT.`
6. **Authentication:** leave the key off.
7. **Review:** save.

## 3. Start the worker

```sh
# terminal 3
pnpm --filter @agent-platform/worker start
```

This is the generic worker: it serves every agent of its tenant, `acme` ([`tenants/acme`](../../../tenants/acme)). It reads the integration, runs its MCP server,
registers the **Holidays assistant** agent and waits for runs. It picks up changes to integrations by itself; restart it
if you change an agent file. `OLLAMA_URL` defaults to `http://host.docker.internal:11434`.

## 4. Admit the job (manager)

Wait until the worker says it is serving `holidays-assistant`: what a manager admits includes the agent and the APIs it
reads. Sign in as **Mia**, open **Jobs**, and on **Italian holidays** click **Admit to catalog**. Give `operator` both **view**
and **run**, then save.

## 5. Run it

Sign in as **Bob** (an operator), open **Jobs** and click **Run now** on **Italian holidays**. Then open **Runs** and
pick the run: it shows the answer, a timeline and every model and tool call
([run-record.md](../../../docs/run-record.md)).

Or do both from a terminal, which also prints the run's audit entries:

```sh
# terminal 4
pnpm --filter @agent-platform/worker run-job holidays-italy
```

The right answer is six holidays: 15 August, 4 October, 1 November, 8, 25 and 26 December.

## Things to try

- **Another question:** edit `input.question` (and `test.expect`) in the job file and restart the control API. Without `DATABASE_URL` it
  keeps everything in memory, so add the integration again (step 2) before you admit the job. A changed job stays out of
  the catalog until a manager admits it.
- **Another model:** change `model.id` in the agent file, restart the worker, then admit the job again, because the
  model is part of the agent's definition.
- **Least privilege:** delete the integration while the worker runs: the job shows *changed since admitted*, a run is
  refused, and a run already under way stops. Add it again with a different operation ticked:
  the worker leaves the agent out, because its file names a tool that is not offered.
- **Your own scenario, in the console:** as Carol, add your API under **APIs**, make an agent under **Agents** and a job
  under **Jobs**. Wait until the agent shows *served by the worker*, then admit the job as Mia. Nothing is restarted.
- **Your own scenario, as files:** copy the agent file and the job file and edit both, restart the control API, add your
  API in the console, restart the worker, and admit the new job.

## How reliable it is

The platform controls what the model may call, not whether its answer is right. In a few trial runs on 2026-12-13,
`qwen3.8:27b-mlx` answered correctly three times out of three. `qwen3-coder:30b` answered correctly two times out of
five: in the others it added a June holiday or ran out of steps. Check the answer before relying on a model.

## If it does not work

| You see | Cause |
| --- | --- |
| Worker: `no API integration "holidays" is saved` | Step 2 is missing, or the name differs |
| Worker: `does not offer holidays...` | Another operation was ticked in step 2 |
| `403 forbidden` from `run-job` | The job is not admitted, has changed since, or `operator` has no **run** |
| Jobs: *changed since admitted* | The job, agent file or integration changed, or the job was admitted before the worker registered the agent. Admit it again |
| `agent is not registered` | The worker is not running |
| `no answer after 3 minutes` | No worker on this task queue, or the model is still loading |
| Admitting says `the worker has not picked up` | The worker is not running, or has not yet seen the last change: try again in a few seconds |
| Run is `parked` with a `release` entry | The worker serves something else than what was admitted: admit the job again |
| Run is `parked` | Ollama is not reachable, or the model has no tool support |

## Limits

- The worker runs the MCP server inside its own process. A deployment would install it apart.
