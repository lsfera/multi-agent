# The box: one LLM step, isolated (DRAFT)

Items marked [Unverified] or "lean" are not decisions.

The box runs one step of one agent: it builds the prompt, asks the model and checks the answer. Everything it needs comes
in the request and nothing is kept, so two runs share nothing and a request can be sent again to reproduce a problem. It
proposes only: tools, policy and approvals stay outside, with whoever asked.

**The generic worker uses it when `BOX_URL` is set.** Without it the worker runs the step in its own process.

## Contract

It is for any box, in any language: [box.v1.schema.json](../contracts/schema/box.v1.schema.json) gives the shapes, and
[the cases](../contracts/conformance/box.v1) what a box does with them. Both are a draft and may still change.

| Request | Answer |
| --- | --- |
| `GET /ping` | `200 {"status": "Healthy"}` |
| `POST /invocations` with an `Invocation`: `{spec, tools, input, step, history, team?, assigned?, skills?, date?}` | `200` and an `Answer`: `{proposal, call}` |

`spec` is the agent spec, `tools` the descriptor of every tool it names, `history` the steps the runtime recorded. A lead (a spec with
`team`) is sent `team`, the id and description of each member; a member's run is sent `assigned`.
`proposal` is a tool call, a result, or an answer it cannot use; `call` is what the model was asked and what it answered.
A `Refusal` is `{error, retryable, call?}`: `400` bad request, `413` over 4 MiB, `422` will fail again, `503` may work
later. The paths follow AWS AgentCore Runtime's [Unverified against it]. This repository's box and worker decode the
same shapes with the types in `packages/arc-llm/src/box.ts`.

Settings, with no defaults: `MODEL_PROVIDER` (the `model.provider` of the specs it serves) and `MODEL_URL` (an
OpenAI-compatible base URL, for example `http://host.docker.internal:11434/v1`). `PORT` defaults to 8080. The box takes
**no model key**, so it works with a local model or behind something that adds the key. It has no authentication of its
own. Only its runtime may be able to reach it.

### What the schema cannot say

The cases pin these, down to the wording of the prompt and of each `problem`. A change to any of them is a change of the
contract: request hashes, recordings and traces depend on them.

- **Tools** are offered in the spec's order, then `read_skill` for an agent with skills, `delegate` for a lead, `ask_user` for a conversation and
  `finish_run`, each with `note_to_self` first. A `.` in a name is `__`
  to the model.
- **Data in the prompt** is written as ECMAScript's `JSON.stringify` writes it (its spelling of numbers, number-like
  member names first, only the escapes JSON needs), then `<` as `<`. Past 6000 UTF-16 units it is cut, one unit
  short rather than through a surrogate pair, and says how much was left out.
- **The model's answer:** only the first call counts. The note is `note_to_self`, or else the text, trimmed, at most 500
  units. No call, an argument that is not a single value, or a result that does not fit the spec's `output` is an
  `invalid` proposal whose `problem` the model is told next time.
- **Turned away:** a tool without its descriptor, a reserved name and a provider it does not serve.
- **Failures:** a refusal or a cut-off answer is `422`. A model endpoint that returns `408`, `409`, `429` or `5xx`,
  cannot be reached or sends no JSON is `503`. The box never retries.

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

`pnpm --filter @agent-platform/box test` runs the cases against this box in process, checks that they fit the schemas,
and that a step run in a box gives the same request, proposal and span as the worker's own. The worker's test runs a
whole run with `BOX_URL`.

To test **any image**, set `BOX_IMAGE`:

```sh
BOX_IMAGE=agent-box pnpm --filter @agent-platform/box test
```

It runs every case against the image with the settings above, on a network with no way out, next to a stand-in model,
and checks that it has no shell, does not run as root, does not start without its settings, listens on `PORT` and stops
when asked. Two more tests are only for a Node image. CI does not build or scan the image yet.

## In another language [Unverified]

Not a decision: the box is TypeScript on Node today, and a port to Go or Rust would work. The advice is to wait.

**Today.** One esbuild bundle run by Node 26 in a `FROM scratch` image (the local build is 213 MB, almost all of it the
Node binary). The box's own code is 156 lines; the logic is in `packages/arc-llm` (`prompt.ts`, `brain.ts`, `box.ts`,
`spec.ts`, about 900 lines), which the worker also runs in its own process when `BOX_URL` is not set.

**What a port gains.** A static binary of roughly 10 to 20 MB [typical for Go or Rust, not built here], and no Node runtime
in the attack surface: Node's permission flags guard from inside the process, and a static binary has no shell, no libc and
no interpreter to guard.

**What it costs.**

- Two implementations of the prompt and the brain, kept in step by the conformance cases alone. A prompt change is a
  contract change ([above](#what-the-schema-cannot-say)) and would be made twice.
- The cases pin what is easy to get subtly wrong elsewhere: data written as ECMAScript's `JSON.stringify` writes it
  (number spelling, number-like member names first), cuts at UTF-16 units that stop one unit short rather than through a
  surrogate pair, and the exact wording of the prompt and of each `problem`. `contracts/conformance/box.v1` has four
  files, and whether they cover these edges is not checked.
- The box decodes requests with the same `arc-llm` types as the worker; a port would decode against the JSON Schema.

**When to do it.** After the contract leaves draft and the cases cover the number, truncation and wording edges. First step
then: a spike in Go that passes `BOX_IMAGE=... pnpm --filter @agent-platform/box test` unchanged, and a comparison of size
and scanner findings with the Node image.

## Open

- A box for each run, and a runtime port with one adapter per place it can run. Today the worker knows a URL.
- Model keys (Anthropic, OpenAI) without giving them to the box, and an egress proxy that allows the model only.
- The image digest as part of a release ([jobs.md](jobs.md#releases)).
- Only arm64 has been built. CI should build, test and scan the image.
