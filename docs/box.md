# The box: one LLM step, isolated (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

The box runs one step of one agent: it builds the prompt, asks the model and checks the answer. Everything it needs comes
in the request and nothing is kept, so two runs share nothing and a request can be sent again to reproduce a problem. It
proposes only: tools, policy and approvals stay outside, with whoever asked.

**The worker does not use it yet.** It still runs the step in its own process.

## Contract

| Request | Answer |
| --- | --- |
| `GET /ping` | `200 {"status": "Healthy"}` |
| `POST /invocations` with `{spec, tools, input, step, history}` | `200` and the proposal: a tool call, a result, or an answer it cannot use |

`spec` is the agent spec, `tools` the descriptor of every tool it names, `history` the steps the runtime recorded.
A refusal is `{error, retryable}`: `400` bad request, `413` over 4 MiB, `422` will fail again, `503` may work later.
The shape follows AWS AgentCore Runtime's [Unverified against it].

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

**Outbound traffic is open unless the network closes it.** On Docker's default network the box can reach the internet
and ports published on the host. An `--internal` network closes everything, the model included, unless the model (or a
proxy to it) is on that network.

## Why from scratch

Measured on 2026-12-13 (arm64, Grype 0.122.1), same script in each:

| Base | Size | Findings | Of which fixable |
| --- | --- | --- | --- |
| `FROM scratch`, libraries patched at build | 213 MB | 39 (10 high) | 0 |
| `distroless/nodejs26-debian13:nonroot` | 258 MB | 48 (12 high) | 0 |
| `FROM scratch`, libraries as in the Node image | 213 MB | 47 (12 high) | 8 |
| `node:26-trixie-slim` as it is | 392 MB | 225 (85 high) | 47 |

The high ones left in the first row are four CVEs in glibc and the GCC runtime with no fix from Debian. Distroless is the
close alternative: Google rebuilds it, so nobody here has to; in exchange it carries more (OpenSSL, among others) and
new fixes arrive on their schedule. Docker Hardened Images were not tried: pulling them needs a Docker login.

## Tests

`pnpm --filter @agent-platform/box test` checks the contract in process. With the image built,
`BOX_IMAGE=agent-box pnpm --filter @agent-platform/box test` also runs it with the settings above on a network with no
way out, next to a stand-in model. CI does not build or scan the image yet.

## Open

- The worker sending its steps to the box, behind a runtime port with one adapter per place it can run.
- Model keys (Anthropic, OpenAI) without giving them to the box, and an egress proxy that allows the model only.
- The image digest as part of a release ([jobs.md](jobs.md#releases)).
- Only arm64 has been built. CI should build, test and scan the image.
