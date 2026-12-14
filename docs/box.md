# The box: one LLM step, isolated (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

The box runs one step of one agent: it builds the prompt, asks the model and checks the answer. Everything it needs comes
in the request and nothing is kept, so two runs share nothing and a request can be sent again to reproduce a problem. It
proposes only: tools, policy and approvals stay outside, with whoever asked.

**The generic worker uses it when `BOX_URL` is set.** Without it the worker runs the step in its own process.

## Contract

| Request | Answer |
| --- | --- |
| `GET /ping` | `200 {"status": "Healthy"}` |
| `POST /invocations` with `{spec, tools, input, step, history}` | `200 {proposal, call}` |

`spec` is the agent spec, `tools` the descriptor of every tool it names, `history` the steps the runtime recorded.
`proposal` is a tool call, a result, or an answer it cannot use; `call` is what the model was asked and what it answered.
A refusal is `{error, retryable, call?}`: `400` bad request, `413` over 4 MiB, `422` will fail again, `503` may work
later. The schemas are in `packages/arc-llm/src/box.ts`, which the box and the worker both use. The paths follow AWS
AgentCore Runtime's [Unverified against it].

## From the worker

With `BOX_URL` set, every model step of `apps/worker` goes to that box. Policy, approvals, tools and keys stay in the
worker. The example workers run their steps themselves.

- A box that cannot be reached or understood fails the step, and the run parks. The worker does not run it instead.
- A box serves one provider. A spec naming another is refused, and a spec naming none is asked for the worker's
  `MODEL_PROVIDER` (default `anthropic`, which a box cannot serve yet): set it to the box's.
- The worker puts the `gen_ai.chat` span on the run's trace from `call`, with the same attributes as its own call and
  `arc.runtime=box`.

**One box is shared by every run that reaches it.** It keeps nothing between requests, but one process serves them. A box
of its own for each run is for whatever runs the box to give, and nothing here does that yet.

Settings, with no defaults: `MODEL_PROVIDER` (the `model.provider` of the specs it serves) and `MODEL_URL` (an
OpenAI-compatible base URL, for example `http://host.docker.internal:11434/v1`). `PORT` defaults to 8080. The box takes
**no model key**, so it works with a local model or behind something that adds the key.

It has no authentication of its own. Only its runtime may be able to reach it.

## Image

`apps/box/Dockerfile` starts `FROM scratch` and holds only the Node binary, the libraries it links to, their package
records and one bundled script (our code and Effect). No shell, no package manager, no npm, user `65532`.

```sh
docker build -f apps/box/Dockerfile -t agent-box .
```

- Node comes from a `node:26-trixie-slim` digest. Move the digest for a new Node.
- The libraries are brought to Debian's latest fixes during the build, because that Node image lags them.
  `--no-cache-filter rootfs` takes new ones. Two builds can therefore differ; a release would name the built digest.
- The package records are what let a scanner see the library versions. Without them it would report nothing.

Node also limits itself (`--permission`): no file access beyond its script, no child processes, workers or native addons,
no code made from strings. `--allow-net` is experimental in Node 26.

## Running it

The image cannot make its runtime safe. What the test runs it with, and what a runtime should:

```sh
docker run --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --pids-limit=64 --memory=256m --cpus=1 \
  -e MODEL_PROVIDER=ollama -e MODEL_URL=http://host.docker.internal:11434/v1 -p 127.0.0.1:8080:8080 agent-box
```

Then start the worker with `BOX_URL=http://localhost:8080` (from the devcontainer,
`http://host.docker.internal:8080`).

**Outbound traffic is open unless the network closes it.** On Docker's default network the box can reach the internet
and ports published on the host. An `--internal` network closes everything, the model included, unless the model (or a
proxy to it) is on that network.

## Why from scratch

arm64, Grype 0.122.1, same script in each. The first three were measured on 2026-12-14, the last two the day before.

| Base | Size | Findings | Of which fixable |
| --- | --- | --- | --- |
| `FROM scratch`, libraries patched at build | 213 MB | 39 (10 high) | 0 |
| `distroless/nodejs26-debian13:nonroot` | 258 MB | 48 (12 high) | 0 |
| `dhi.io/node:26-debian13` (Docker Hardened) | 202 MB | 0 reported, **not true** (below) | - |
| `FROM scratch`, libraries as in the Node image | 213 MB | 47 (12 high) | 8 |
| `node:26-trixie-slim` as it is | 392 MB | 225 (85 high) | 47 |

The high ones left in the first row are four CVEs in glibc and the GCC runtime with no fix from Debian. Distroless is the
close alternative: Google rebuilds it, so nobody here has to; in exchange it carries more (OpenSSL, among others) and
new fixes arrive on their schedule.

**Docker Hardened Images: do not read Grype's zero.** Docker's own published statements
([advisories](https://github.com/docker-hardened-images/advisories), `dhi/vex`) for the exact package versions in that
image list 9 CVEs as affected, 3 of them high, 20 under investigation, 8 as not affected and 69 as fixed. The three high
ones are three of our four; the fourth is fixed there. Grype reports none of them: in the records looked at, it holds an
affected version range only where there is a fix. Its Node is 26.14.0, and pulling it needs `docker login dhi.io`, in CI
too.

## Tests

`pnpm --filter @agent-platform/box test` checks the contract in process, and that a step run in a box gives the same
request, proposal and span as the worker's own. The worker's test runs a whole run with `BOX_URL`. With the image built,
`BOX_IMAGE=agent-box pnpm --filter @agent-platform/box test` also runs it with the settings above on a network with no
way out, next to a stand-in model. CI does not build or scan the image yet.

## Open

- A box for each run, and a runtime port with one adapter per place it can run. Today the worker knows a URL.
- Model keys (Anthropic, OpenAI) without giving them to the box, and an egress proxy that allows the model only.
- The image digest as part of a release ([jobs.md](jobs.md#releases)).
- Only arm64 has been built. CI should build, test and scan the image.
