# Tools in any language: write one as an MCP server, Python first

Written 2026-12-24, from Luca's remark that a tool of one's own has to be JavaScript. Decided the same day: a tool is an
MCP server in a container image, and Python comes first. All seven decisions at the end were accepted as recommended the
same day, and the first real tool will run on a Docker host. Items marked [Unverified] are not confirmed. Each iteration
is its own branch from `main`, merged when CI is green.

| Iteration | Status |
|---|---|
| M1 Lock installed servers down | done; what was learned is under Iterations. How it works: [mcp.md](mcp.md#what-a-server-may-reach) |
| M2 A Python starter and a check | done; what differs from the design is under Iterations. How to use it: [write-tools.md](write-tools.md) |
| M3 From source to a pinned image, with a first real tool | built; the image is not pushed yet, so `due-date` is not in the catalog. What was learned is under Iterations |

## Context

The generic worker runs no tool code of its own. It calls tools over the network, so most can be in any language already:

| Kind of tool | Where it runs | Language |
|---|---|---|
| API integration | an HTTP service somebody already runs | any |
| Catalog server ([mcp.md](mcp.md)) | a container per tenant, or its publisher | any |
| Data source ([database.md](database.md)) | PostgreSQL | SQL |
| `toolFromPromise` | inside a worker of one's own (examples 01 and 02) | TypeScript or JavaScript |

What is missing is a way to go from **a function to a tool**. Someone with twenty lines of Python has to work out the MCP
server, the token check, the image, the entry and the manifest alone. The installer then runs the result on the same
network as the database, with no limits. That was acceptable for a few reviewed products; it is not for code written here.

## What was tried

A small Python server (`mcp` 2.4.1, Python 3.14 on Alpine) against the platform's own client, in throwaway containers on
Docker 29 (arm64), on 2026-12-24:

| Tried | Result |
|---|---|
| Our client connects, checks name, version and schemas, and calls | works, with no change to our code |
| A function that returns a typed object, or a list of them | arrives as rows with the declared fields |
| A wrong value, or an exception in the function | the call fails with a code; the exception's text does not reach the agent |
| A call that takes 6 s | given up after 4 s |
| A Dex token for this installation | accepted |
| Another tenant's token, a made-up one, none | refused |
| Read-only disk, no capabilities, not root, 256 MB, half a CPU | works: answers 1.2 s after starting and uses 62 MB; the image is 142 MB |
| Writing to `/tmp` on that read-only disk | fails, unless `/tmp` is given as memory |
| A Docker network with no way out | other containers on it are reached, the internet is not |
| **The network installed servers join today** | **Postgres, Temporal and the internet are all reached** |
| The same code with `mcp` 2.0.1 and 2.4.1 | the input schemas have different digests, so the manifest no longer matches |
| Building on an image that is only on this machine, by digest, as the installer does | fails: Docker looks for it in a registry. Running it by digest works |

## Options

| | How it works | Drawbacks |
|---|---|---|
| **A. An MCP server in an image** | the author's code in a container, installed and granted as catalog servers are now | an image to build and keep in a registry |
| **B. An HTTP service with an OpenAPI document** | works today, as an API integration | the author has to run it somewhere, reachable from the worker |
| **C. Code inside a pack, run by the platform** | the least work for the author | a tenant may upload a pack, so the platform would run strangers' code: a real sandbox, dependencies and another kind of review |
| **D. Workers in other languages** | the function runs in the worker, as TypeScript does now | the policy checks and the run record would be written again for each language |

**Chosen: A** (Luca, 2026-12-24). Grants, policy, approvals, admission and the run record stay as they are, and the
platform itself stays TypeScript. B remains right for a service that already exists. C could come later, on top of A.

## Design

### The check is about the image, not the language
`pnpm author check-tool` treats the image as a closed box: it starts it as the installer would and talks to it as a worker
would. Whatever passes is a good tool, whoever wrote it and in whatever language. A second language then needs a starter
and nothing else.

### What the author has
```
tools/due-date/
  tool.py            the functions: names, typed parameters, typed answers
  server.py          from the starter, not edited: transport and token check
  requirements.txt   every dependency pinned, with hashes
  Dockerfile
  manifest.json      what an agent may see and what policy goes by
  entry.json         title, licence, needs, assessment
  examples.json      calls, and the answers they must give
```

- `new-tool` writes a folder that passes the check as it stands. Only Docker is needed, not Python.
- **The manifest is drafted, never decided.** Parameters and digests come from the running server, and the answer's
  fields are proposed from the function's return type. Whether it writes, its classification and its capability are left
  empty, and the check refuses the folder until a person has filled them in. What the server says about itself is not
  used for these, as now.
- The folder is not in the catalog. Only a pinned image is (M3), so an unfinished tool cannot stop the API or a worker
  from starting.

### What the check does
1. Builds the image and starts it with the installer's own arguments (one function, used by both).
2. Asks with no token, an expired one and one for another audience. Each must be refused.
3. Connects through the platform's client, with the manifest.
4. Makes the calls in `examples.json` and compares the answers. An example that writes runs only with `--writes`,
   because it really acts.
5. Says what is wrong in the author's terms: slower than the limit, over 32 KB, a parameter the platform cannot offer, a
   write to disk.

### How an installed server is confined
For every installed server, not only our own:

- Read-only disk with a small `/tmp` in memory, no capabilities, no new privileges, not root, and limits on memory, CPU,
  processes and logs. An entry may ask for more memory or CPU, and whoever grants it sees that.
- **A network of its own kind**, named in the entry and so part of what is reviewed and granted:

| `network` | What the server reaches |
|---|---|
| `closed` (the default) | the worker, the installer and the token issuer; no internet, no database, no Temporal |
| `open` | the internet as well, for a tool that calls an API |
| `platform` | today's network, for an entry that needs a database on it |

No installed entry ships today, so the new default breaks none. The one test entry (`fake-kb`) reads Postgres and will
say `platform`.

- `config` becomes optional. Without it nothing is built on top of the image: it runs by its digest, so a tool can be
  tried from the author's machine with no registry.
- The issuer has to be reachable, because the server fetches its keys. Locally `dex-mcp` joins the `closed` network. How a
  closed server gets the keys of an issuer elsewhere is open.

### Writes
The rules of [mcp.md](mcp.md#writes) hold: every write waits for a person, and says how a repeat is handled. The starter's
write says `ledger`, so the platform sends it at most once and leaves a doubtful one to a person. An author whose API takes
a key can change that, once a repeat has been seen to act once.

### What stays the same
- **Packs.** A pack names the server under `requires` and its preview says who has to grant it. It still cannot bring one:
  an uploaded zip must never be a way to run code here.
- **Grants and admission.** A new image is a new entry version, to be granted again, and the jobs that use it to be
  admitted again.
- **The workflow, policy and the worker's code.** No change is expected.

## Iterations

**M1. Lock installed servers down.** The arguments, `network`, optional `config`, and the networks in Compose and the dev
container. Useful by itself, and it comes before anyone's code runs. Tests, on real Docker:
- a closed server reaches neither Postgres, Temporal nor the internet, and the worker still calls it;
- it cannot write to its disk, is not root, and one that eats memory is stopped without harm to the others;
- `fake-kb` still installs, and its image (Google's Toolbox) runs under the same limits.

These are also the first tests of the installer's Docker path: until then CI installed no real server.

Learned while building it (2026-12-24, Docker 29):
- An internal network is not closed by itself: Docker keeps an address of the host on it, and with it the ports the host
  publishes. An isolated gateway takes that address away, from Docker 28 on. So the installer looks at the network's
  settings and Docker's version instead of trusting its name.
- A closed server cannot look up outside names either, which would be a way to carry data out.
- The Toolbox needs nothing beyond the usual limits.
- Closed servers can still reach each other, across tenants. What guards them is the token each asks for
  ([mcp.md](mcp.md#gaps)).

**M2. A Python starter and a check.** `new-tool` and `check-tool` in the author's kit, a skill for writing a good tool
(small answers, clear failures, nothing kept between calls), and the guide. Tests: the starter passes as it stands, and
each of these fails with a message that says why: any token accepted, a schema that changed, a slow call, an answer that is
too big, a write to disk, an example with another answer.

Built (2026-12-24), with these differences:
- A third command, `draft-manifest`, writes the manifest from the running server, so that `check-tool` changes no file. It
  keeps what a person decided, and reports a new optional parameter or field instead of showing it to agents.
- The starter has no write, because it would have nothing to write to. The skill's example is one, with `ledger`, and the
  tests build and check it.
- `requirements.in` names what the tool needs, and a stage of the Dockerfile makes `requirements.txt` from it with every
  hash, leaving out versions younger than a day.
- The check has its own token issuer, so it can offer tokens that have run out, or are for somebody else.
- A tool of one's own cannot ask for the `platform` network.
- "Any language" is tested with a server in plain Node that uses no MCP library.

**M3. From source to a pinned image, with a first real tool.** CI builds each `tools/<id>` for amd64 and arm64, checks it
and, on `main`, pushes it. `pin-tool` writes `mcp-catalog/<id>/` with the digest, as a change to review. The first tool is
**`due-date`**: an invoice date, a number of days and a country give the day a payment is due, skipping weekends and public
holidays, with Python's `holidays` package. It needs no key and no internet. An agent uses it in a test on real Postgres
and Temporal, with a scripted model.

Built (2026-12-24), and learned while building it:
- The package is MIT and covers 250 countries, each for the years it knows. Asked about a year it does not know, it sees
  no holiday at all, so the tool says that it does not know.
- Holidays differ inside a country (Easter Monday is one in England and not in Scotland), so the tool also takes a region.
- **It counts all days and moves only the last one**, to the next working day. A contract that counts working days would
  need another tool.
- `pin-tool` tries the pushed image itself before it writes the entry, and refuses another image under a version that the
  catalog has.
- CI pushes a version once. It compares the files with those the image was built from, and asks for another version when
  they have changed.
- Both kinds of processor are checked on machines of their own. The pushed image is built for the other kind by emulation.
- Still to come: the first push, which publishes the image, then the entry in `mcp-catalog/` and a client for it in
  `deploy/compose/dex-mcp.yaml`.

**Later, when someone asks:** a starter for Go or TypeScript, and a list of hosts an `open` server may reach.

## Limits

- **A container is not a sandbox for hostile code.** It shares the machine's kernel. The code is still reviewed; the
  limits are for mistakes and for a dependency that turns bad.
- **Building is not confined.** Installing Python packages can run their code, with network, on the author's machine or in
  CI. Pinned hashes are what guards against a changed package.
- **`open` means everything**, private addresses near the Docker host included, until there is a list of hosts.
- **Docker hosts only**, which is where the first real tool will run (Luca, 2026-12-24). The installer does not run in a
  cluster ([production-plan.md](production-plan.md)). There, the operator would have to run the
  image behind https and add it as a hosted entry. That sends a fixed key, which the starter does not take.
- **Flat values.** A parameter is a text, a number or a yes/no, and an answer is text or rows of those. A function over a
  list or a file has to fetch it itself, from an id. Policy looks at one amount per call and an approver sees that call's
  ids and amounts: a list of payments would pass as one. Reads do not have that problem, so lists could come for them
  first ("structured arguments" is open in [agent-spec.md](agent-spec.md)).
- **Time and size.** 4 seconds a call, or up to 30 for a read that says so, and 32 KB an answer, of which a model is
  shown the first 6,000 characters.
- **An agent learns only a code when a call fails.** What the model should know ("no such country") has to be an answer,
  not an exception. The starter shows this.
- **Upgrading the MCP SDK can change the digests**, as the trial showed. So an upgrade means a new manifest, a new grant
  and new admissions, even when the function has not changed.

## Decisions

All accepted as recommended (Luca, 2026-12-24): the first option of each.

1. **Where the source lives.** In this repository under `tools/`: code, manifest and image are reviewed together, and CI
   builds them. Or in the author's own repository, with only the entry here: possible either way, as an entry takes any
   image by digest, but nothing then ties the image to the reviewed code.
2. **The TypeScript-only rule in `CLAUDE.md`** ("no Python binding or uv tooling"). Keep it for the platform and add that a
   tool may be in any language. Or keep it whole, and tools live elsewhere (see 1).
3. **What a server reaches.** `closed`, `open` or `platform`, as above. Or a list of allowed hosts from the start: safer
   for tools that call an API, but it needs a proxy that every such call goes through, and M1 becomes much larger.
4. **The code around the function** (transport, token check). Copied into each tool by the starter: nothing to publish,
   and the check finds a copy that is out of date or was broken. Or a Python package or base image of ours: one place to
   fix, but then we maintain and publish Python.
5. **One container per tenant**, as now. All jobs of the tenant share it, and it holds that tenant's key for the tool. Or
   one per run, which is closer to the shared-nothing runs Luca asked for: about a second more at the first call, and
   something has to start containers while runs are under way.
6. **What an AI assistant may do.** `check-tool` is a command only: an assistant can run it where its user is asked first.
   Or it is also a tool of the `agent-author` server: smoother, but that server only reads and writes the author's
   folders today, and this one would build and run code.
7. **Which registry.** GitHub's, beside the code: CI needs the right to write packages, which it does not have today. Or
   the operator's own. This repository is public, and a pushed image is published to whoever can read that registry, so
   nothing is pushed before M3. GitHub does not give a new package the repository's visibility, so it may be private at
   first [Unverified until the first push].
