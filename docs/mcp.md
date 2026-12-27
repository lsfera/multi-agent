# MCP servers from the catalog (DRAFT)

Items marked [Unverified] are not confirmed.

A catalog entry turns an existing MCP server into tools a spec can list. Specs, the workflow and the tool policies do
not change.

```mermaid
flowchart LR
  entry["mcp-catalog/#lt;id#gt;/ (reviewed in git)<br/>entry.json: what to run<br/>tools.yaml: server configuration<br/>manifest.json: what agents may see<br/>seed.sql: optional database setup"]
  console["Console<br/>review, connect, tools, grant"]
  api["Control API<br/>stores the grant"]
  installer["Installer (Docker)"]
  container["One container per tenant, verified"]
  hosted["Server hosted by its publisher"]
  worker["Generic worker: mcpCatalog"]
  entry -. reviewed in .-> console
  entry -. what to run .-> installer
  console --> api
  installer -- polls --> api
  installer --> container
  worker -- reads grants --> api
  worker --> container
  worker -- bound key --> hosted
  worker --> tools["ToolCatalog"] --> run["agentRun"]
```

An entry is either **installed** (an image the installer runs, one container per tenant on each worker machine) or
**hosted**: a server its publisher runs, at an address the entry gives, so nothing is installed.

## Entries

`mcp-catalog/` ships two entries. `due-date` is a tool of our own, installed: it works out the day an invoice must be paid,
and reaches nothing ([write-tools.md](write-tools.md#a-tool-in-this-repository)). To install it for `acme` on a
development machine, set `SECRET_MCP_DUE_DATE_ACME=dev-mcp-due-date-acme` for the installer and the worker.

`deepwiki` is a server hosted by its publisher (Cognition's DeepWiki, no key) that answers
questions about a public GitHub repository. It is a hosted entry, so nothing is installed and Docker is not needed.
The dependency advisor uses it ([use case 08](../agents/examples/dependencies/README.md)). Of the server's three read
tools two are offered, because the third returns a repository's whole wiki, and its terms of service have not been
reviewed [Unverified]. A Postgres knowledge base was the first entry and was removed (Luca, 2026-12-14: not useful).
`pnpm --filter @agent-platform/installer mcp-catalog add <id>` drafts an entry; review it and pin the image by digest
before installing. Only folders are entries: `mcp-catalog/README.md` is not one.

Tests use their own entry, `fake-kb` in `packages/testing/catalog` (`testCatalogRoot`): the installer, the daemon and
the console's catalog page (the browser test sets `CATALOG_DIR`) need one. `packages/arc-mcp/test/confined.test.ts`
installs it for real, and a small server of ours that says what it can do from inside
(`packages/testing/probe-server`), on networks the test makes.

## Use it

```sh
# from the dev container (it shares the Compose network with the server)
export MCP_OIDC_ISSUER=http://dex-mcp:5557/dex   # already set in a rebuilt dev container
export SECRET_MCP_<ID>_ACME=...                  # the server's Dex client secret for tenant acme (below)
pnpm --filter @agent-platform/installer mcp-catalog install <id>   # by hand, tenant acme
MCP_CATALOG=<id> pnpm --filter @agent-platform/triage-example worker
```

Or from the console: run the control API and `pnpm --filter @agent-platform/installer serve`, sign in as a tenant
administrator, open **Catalog**, and grant the server. The generic worker (`apps/worker`) serves every server granted to
its tenant, ready and as reviewed: a new grant, or a removed one, is picked up within seconds, and an agent made in the
console can list its tools. Before every call it checks that the grant still stands as it was. The example workers take
`MCP_CATALOG=granted` instead, read at startup.

The control API and the worker each read the catalog folder (`CATALOG_DIR`, default `mcp-catalog/`). A worker whose
copy of an entry differs from the granted one does not serve it, and says so in its log. The generic worker
connects to a catalog server at its first call, and checks it then: while it cannot be reached, its calls fail (a read
is reported to the model, and the run parks once out of repairs) and the other agents are not affected; once it
answers, it is used again. One that cannot be served at all (a hosted server with no key bound) leaves out only the
agents that need it, and is tried again every 30 seconds. The data sources and catalog servers must not share an id:
the API and the worker refuse to start. A tool name another source of the tenant offers is refused when granting, and
an API integration that would offer a granted tool's name is refused when saved.

## On several machines

An installation made by `release.sh` ([hosts.md](hosts.md#tool-servers)) has an installer on each worker machine, and a granted
server runs on every one of them, for the workers beside it. In development there is one installer.

- **The grant is a decision, and each machine carries it out by itself.** An installer reads what is granted, looks at what its
  Docker has, and puts right what differs. So a new machine gets every server without anyone granting it again, and one that was
  removed or stopped by hand comes back within seconds. A server has a minute to answer after its start. An install that failed is
  tried again after 15 s, and each time after twice as long, up to 5 minutes.
- **Each says what it has** every 15 s (`POST /installer/hosts`, table `tool_hosts`). A machine that has said nothing for a minute
  counts as away, and after 10 minutes it is forgotten. The console shows the server as **installed** when it runs on all of them,
  and otherwise on how many, with what is wrong on each.
- **A call goes to the server beside the worker.** When that one is down, or not installed yet, and another machine has it, the
  worker leaves the call to a worker there. It has done nothing by then: no policy was asked and nothing recorded. When no machine has
  it, the call fails, and is tried again as any other.
- **So an installed server must keep nothing of its own**, neither on its disk nor in memory: the next call may reach another copy.
  What it has to remember belongs in a system behind it.
- A changed secret does not reach a server that runs: it got the old one at its start. Grant the server again.
- An entry with a `seed`, or one on the `platform` network, is refused on a worker machine, which has neither the database nor that
  network.
- **An installer has a credential for each tenant** (`INSTALLER_TOKENS=acme=…,globex=…` on the API, the secret `installer` of each tenant on
  the machine), and with it sees and says only what is that tenant's. `INSTALLER_TOKEN` is one for all tenants, for a single installer.
  No tenant can bind the secret `installer` to anything: the name is the platform's.

## What a server may reach

An installed server runs somebody's code, so it gets the least it can work with. Every one, whatever its entry says:

- is not root, has no kernel capabilities and cannot gain any;
- cannot write to its disk. `/tmp` is 16 MB in memory, and no program can be run from it;
- has at most 128 processes and 20 MB of logs, and 256 MB of memory and half a processor unless the entry asks for more.
  One that takes more memory is stopped and started again; the others do not notice.

The entry says what it reaches, and the console shows it to whoever grants the server:

```json
"network": "closed",
"limits": { "memoryMb": 512, "cpus": 1 }
```

| `network` | What it reaches | Docker network |
|---|---|---|
| `closed` (when left out) | what is put on that network: the workers, the API, the token issuer and the other installed servers. No internet, not even to look up a name | `agent-platform_mcp`, made by Compose (`--closed-network`) |
| `open` | the internet too, and whatever else the Docker host can reach | the one above, and `agent-platform-mcp-open`, made by the installer (`--open-network`) |
| `platform` | the platform's own network, its database and Temporal included, and the internet | `agent-platform_default` (`--network`) |

On a worker machine the first two are `platform-tools`, which `release.sh` makes, and `platform-tools-open`. There is no third.

- **Docker 28 or later is needed** for `closed` and `open`. The closed network has no address of the host on it
  (`gateway_mode_ipv4: isolated`); without that, a server could reach every port the host publishes. The installer looks
  at the network before it starts anything and refuses one that is not closed.
- **Whoever calls a closed or open server has to be on the closed network**: the worker, and the control API for the
  console's try button. Where servers run on worker machines the API is not, so there the button says to try the tool with an
  agent. Locally that is the dev container, which joins it when it is next rebuilt. Until the network
  exists, the installer says so and installs nothing.
- **To make the network by hand**, for a platform that does not use our Compose file:
  `docker network create --internal -o com.docker.network.bridge.gateway_mode_ipv4=isolated agent-platform_mcp`, then
  connect the worker, the API and the token issuer to it.
- **Servers installed by an earlier version keep running as they were**, on the platform's network and with no limits. The
  installer names them when it starts. Granting one again confines it.

An entry without `config` runs as its image is, by digest, with nothing built on top.

## Hosted servers

A hosted entry has `hosted` instead of `image`, `config` and `auth`:

```json
"hosted": {
  "url": "https://mcp.example.com/mcp",
  "key": { "slot": "mcp.<id>.key", "defaultName": "<id>-acme", "description": "Its API key" }
}
```

- The address must be https, or plain http to this machine only (`localhost`, `127.0.0.1`, `[::1]`), with no user,
  password or fragment. The reviewed address is the one used: a grant cannot point elsewhere.
- `key` is optional. When given, a tenant administrator binds a secret name to its slot (**Keys**, tenant level)
  before granting, and the worker sends its value as a bearer token. Without a bound name nothing connects. Which name
  is bound is part of what a manager admits for a job whose agent reads the server: binding another makes the admission
  stale, and the worker connects with the new one within seconds.
- A grant is ready at once, and removing it takes it away at once: the installer never sees hosted grants.
- Connecting checks what it checks for an installed server: name, version, tools and their input schema digests.
- Servers that sign in with OAuth rather than a key (Stripe's, among others) are not covered.

A worker or control API that is not on the server's Docker network needs a published port:
`mcp-catalog install <id> --publish 5055` (bound to 127.0.0.1), then `MCP_URL=http://localhost:5055/mcp`. A `closed`
server cannot be published.

### A key sent as a header

```json
"idempotency": { "header": "Idempotency-Key" }
```

For a server that hands the header on to an API that does the work once per key. The client adds it to every attempt of
the call, the first included: `sha256` of the run id, the server's tool name and the arguments as sent (fixed ones
too). The write is then retried like any idempotent one.

- The same write asked again in one run, at a later step, carries the same key: the API answers with the first result and
  nothing new is made. Two identical writes that are both meant (two equal refunds) cannot be made in one run. Another
  run, a team member's included, has another key.
- **Declare it only after seeing a repeated call do the work once.** A server that drops the header would be retried
  into two writes. Until then use `"none"`.
- An API keeps keys for a limited time (Stripe: 24 hours or more), and the run record shows the platform's own call key,
  not this hash.
- No entry uses it yet. **Stripe's MCP server does not pass it on** (seen in a sandbox, 2026-12-17): `PostCustomers` sent
  twice with one key, and once more with the same key and another name, made three customers and no error. Its writes
  would be `"ledger"`, below, or `"none"`.

### A write the platform remembers (`ledger`)

```json
"idempotency": "ledger"
```

For a server that cannot tell a repeat: it takes no key, or drops the one it is sent. A key cannot be made to work
from the client side alone, so the client keeps a ledger of its own (the control API, table `write_ledger`):

1. The key is the `sha256` of the task (the run, or a team member's lead run), the server, its tool and the arguments
   as sent.
2. Right before sending, the client **claims** the key. The claim is atomic and is never given up.
3. It sends, then keeps the answer under the key.
4. A later call with that key sends nothing: with an answer kept it gets that answer, marked `already_done`; with none
   it fails as in doubt, and the run is escalated to a person.

So a write is sent **at most once per task**, and a retry is safe: it either learns the answer or stops. It is not
exactly once. A write whose answer was lost stays in doubt, and only a person can find out whether it happened: nothing
reads the server back (Stripe's redacts the metadata such a check would read). A ledger that does not answer means
nothing is sent. Two identical writes that are both meant cannot be made in one task. The ledger keeps the answers,
which are content, with no expiry yet.

### Fixed arguments and slow reads

A manifest tool may set arguments itself, and give a read more time:

```json
"fixed": { "includeHiddenCity": false, "limit": 3 },
"timeoutSeconds": 20
```

- `fixed` is sent with every call. The model is not told of these arguments, and its own value for one is overwritten.
  Each must be an argument the server takes, of that type (and in its list of values, when it gives one), and not also a
  parameter or the idempotency argument. The catalog page shows them to whoever grants. The run record holds the model's
  arguments only: the fixed ones are in the entry's version.
- `timeoutSeconds` (at most 30) replaces the 4 seconds of one call, for a read only; a write keeps the usual time. It is
  still tried three times, so a server that hangs costs up to three times as long.

### The public server of the trip demo

`packages/testing/catalog-trip/skiplagged` is Skiplagged's public server: real fares, no key, to compare prices with.
The live demo (`pnpm demo trip`) grants it; the CI trip test never dials it. CI has a job that does not block a merge and
checks that it still matches its manifest and answers (`MCP_PUBLIC=on`). Its terms of service have not been reviewed.

## Authentication

An entry with `"auth": "oidc"` takes only bearer tokens from the issuer in `MCP_OIDC_ISSUER`. The
platform gets them with the client credentials grant and renews them before they run out.

- One client per tenant and server, named like the container (`mcp-<id>-acme`). Its name is the audience, so one
  tenant's token is refused by another's server. Its secret comes from the `SecretStore` under the same name.
- The worker, installer and control API need `MCP_OIDC_ISSUER` and the client secrets; the server container gets only
  the issuer and audience. Without them nothing is installed or connected.
  The installer asks for a token before it changes anything, so an issuer that is down or does not know the client is
  named as the failure.
- **On a worker machine nobody makes clients or their secrets.** Each has an issuer of its own (Dex), which knows a client for every
  tenant of the machine and every such entry of the catalog. The secrets are made from the tenant's secret `installer`, by the worker,
  the installer and the issuer alike: `MCP_OIDC_CLIENT_KEY` names it. When the issuer is replaced it signs with new keys, and whoever
  is refused with an old token asks for another.
- Locally the issuer is a second Dex, `dex-mcp` (`deploy/compose/dex-mcp.yaml`), apart from the console's login. A new
  tenant or server needs a client there. From the host, map `dex-mcp` to 127.0.0.1.
- It runs Dex v2.46.1, pinned by digest. The client credentials grant first shipped in v2.46.0. Dex enables grants for
  the whole server, not per client (dexidp/dex#5202), one more reason to keep it apart from the login Dex.
- [Unverified] Other issuers: this relies on the audience being the client id and on `scope=openid` being accepted.
  Entra ID, Cognito and others set the audience differently.
- Scopes are not used: Dex puts none in these tokens.

## What is checked

| When | Check |
| --- | --- |
| Loading an entry | Strict decoding, image has a digest or the hosted address is allowed, a write says how a repeat is handled |
| Granting | The reviewed entry is still the current one, tools are its own, secrets are bound, Cedar `plugins/grant` |
| Installing | The installer's own catalog has the granted hash; the closed network is closed; containers it did not create are never touched (installed entries only) |
| Admitting a job | Its release holds the version of each catalog server its agent reads (kind `catalog_entry`: the entry, manifest, configuration and seed as hashed); a change to any of them, a removed grant or a failed install makes the admission stale, and its schedule is removed at once. Installing again (to grant another tool) does not |
| Connecting | Server name and version, tool present, input schema digest, parameters compatible |
| Calling | Tenant has an installation, 4 s timeout, only declared result fields, 32 KB cap, errors carry a code only |

Descriptions and policy attributes come from the manifest. The server's own text never reaches the model's tool list.

## Add a server

`mcp-catalog add <id> [--registry <name>]` drafts `entry.json`; the registry is a preview API and its entries carry no
digest, so pin the image yourself. Leave `network` at `closed` unless the server cannot work so. Install, then `mcp-catalog inspect <id>` prints the input schemas and digests for
`manifest.json`. Review the folder in a pull request.

To write a server of your own, start from the kit's: [write-tools.md](write-tools.md).

## Writes

A manifest may declare `"sideEffect": "write"`, and then must say how a repeat is handled:

| `idempotency` | What the platform does |
|---|---|
| `{ "argument": "request_id" }` | Fills that string argument with the call's key; the model never sees it. Retried like any write. |
| `"none"` | Calls it at most once: one activity attempt, a failure or lost answer ends the run `escalated`, and no admission can waive its approval. |

Every write waits for a person, `amountField` puts it under the tenant's cap, a trial stops at it, a kept test never
calls it, and the console's try button refuses it (there would be no approval). The server's own hints are not trusted:
the reviewer decides what writes. `packages/testing/catalog-trip` has one of each kind of check against a real server
(Google's Toolbox over Postgres).

## REST APIs as MCP servers (DRAFT)

`packages/arc-mcp/src/rest` offers chosen `GET`, `POST`, `PUT`, `PATCH` and `DELETE` operations of an API as MCP tools.

- `readOpenApi` reads an OpenAPI 3.x JSON document. Operations that cannot be offered say why: another method, a
  required header or cookie parameter, a non-scalar required parameter, a body that is neither a JSON nor a form
  encoded object, a reference outside the document. A body's values are listed one by one, nested ones included
  (`line_items[0][price_data][unit_amount]`; a list at its first position), each with whether the API needs it:
  always, or whenever something in its group is sent. Groups of free-form keys (`metadata`) are not listed.
- `chooseOperations` takes an allow list or a block list and returns the chosen ids.
- An integration file holds what was chosen: base URL, subscription header if any, and the tools with their description,
  classification, capability and parameters. The server does not read the OpenAPI document. `manifestOf` gives the
  manifest the platform checks the server against.
- The server holds no subscription key. The caller sends it with each call in `x-integration-key` (the `callKey` option
  of `mcpCatalog`), and it is removed from answers.
- The API must be https on a public address unless its host is in `REST_INTERNAL_HOSTS`. Redirects are not followed.
  An answer over 32 KiB or slower than 3 s fails the call.

```sh
INTEGRATION_FILE=./parcels.json MCP_OIDC_ISSUER=... MCP_OIDC_AUDIENCE=... REST_PORT=5000 \
  pnpm --filter @agent-platform/arc-mcp rest-server
```

A tenant administrator makes an integration in the console (**APIs**): import the document, tick the operations,
describe and classify each, choose the key, save. For an operation with a body, each value is **offered** to the agent
under a short flat name, **fixed** for every call, or **left out** (`shapeTool`); every value the API needs must be
offered or fixed. The model, policy and the approval card see only the flat values, so Cedar and the card do not
change. A number can be offered in units and sent multiplied (**scale**: 10, 100 or 1000): an amount the agent gives
in dollars goes to Stripe in cents, and policy sees dollars; a value with a fraction of a cent is refused, never
rounded. An operation can keep only some fields of its answer (`keep`): the server may then read up to 1 MiB and
gives the model those fields, which must fit in 32 KiB. A key goes in a header of its own, or in `Authorization` as a
bearer token or a Basic user (`scheme`). The control API reads the document again on save, so paths and
parameters come from it and only the description and classification from the console. The secret must be listed for the
host (`docs/config-scopes.md`). The key is stored with the integration: one per integration and tenant.

**Anything but a `GET` is a write.** Policy asks a person before each call, and the approver sees the amount and ids, not the rest.
The platform sends the run's idempotency key as `Idempotency-Key`, and our server refuses a write without one: **the
API must honour it**, or a retried call can act twice. A required number of the request can be named the amount
(`amountParam`, *Money at stake* in the console), so the amount limits apply to it. That number is what the model sent:
it protects only when the API itself refuses a wrong one. The currency is not part of policy: the tenant's limit (1000
unless a tenant admin changes or turns it off) is the same number in any currency, so fix the currency of a payment and
read the limit in it [Unverified: a limit per currency is not built].

Agents get the tools through the generic worker (`apps/worker`, `docs/agent-spec.md`). It runs each integration's
server inside its own process, with a token made at startup, and checks before every call that the integration is
unchanged and its key still allowed for the host. A job's admission covers the integrations its agent reads
([jobs.md](jobs.md)).

**Edit** changes a saved integration under its name (`PUT /api/integrations/<id>`), so agents go on naming its tools. The
OpenAPI document is not kept. Without it the words, the sensitivity, the kept fields, the address and the key change, and
operations can be taken away; to add one, to change which values of a body are offered or fixed, or to take over what
changed in the API, the document is given again, and the form keeps what was chosen for everything still in it. An
operation that an agent uses, in git or made in the console, cannot be taken away (409, naming the agent). Deleting the
whole integration is not held back so, as it is the way to stop an API at once: the card names the agents that use it
(`usedBy`), and the button says how many of them will stop working before it deletes anything.

**Try it**, beside each `GET` of a saved integration, calls it once with typed values (`POST /api/integrations/<id>/try`, Cedar
`integrations/try`: tenant administrators). The control API does not call the system itself: it may not reach it, has none of its keys,
and would be fetching an address a tenant chose from where the platform's own services are. It asks a worker of the tenant
through Temporal (the workflow `tryOperation`, one step, no run), which makes the call as it makes an agent's. A worker that
sleeps is started for it. The answer, or why there is none (`TryFailureSchema`: the status the system refused it with, a missing key, a
blocked address), is shown and not kept by the platform; it stays in the workflow's history in Temporal, like what a run
reads, until the namespace's retention ends. The audit names who asked which operation, never the values. A write cannot be tried,
as nobody would approve it. With no worker within 40 s it says so; a worker of before this is one that does not answer.

Not built yet: installing its server apart from the worker (the `rest-server` command above serves one
integration from a file; nothing yet feeds it the saved ones). Whether jobs
get their own key is undecided.

### Try it

`agents/examples/holidays/README.md` adds a real public API as an integration and runs it as an admitted job on the
generic worker, with a local model. `agents/examples/travel/README.md` shows a chat that pays in Stripe's test mode
through Stripe's own API: a form encoded body, a bearer key, fixed values and an amount in cents.

## Stdio

The adapter also speaks stdio (tested against a test server; no catalog entry uses it). No shell is involved and the
child gets the SDK's safe environment plus the manifest's secrets, not ours. It still runs as the worker's user with its
files and network, so use it for reviewed servers only.

## Gaps

- An entry without `auth` has an open endpoint, and the other installed servers, another tenant's included, are on its
  network and can call it. Traffic, tokens and client secrets included, is plain HTTP locally.
- Secrets are visible to whoever can run `docker inspect`.
- Docker hosts only: the installer does not run in a cluster.
- A container is not a sandbox for hostile code: it shares the host's kernel. The entry is still reviewed.
- An `open` server can reach private addresses near the Docker host, and the ports the host publishes. Locally those are
  the development Postgres and Temporal. There is no list of allowed hosts yet.
- A catalog server's write is safe to repeat only if the server takes a key in an argument. Our own REST server takes it
  in a header.
- `INSTALLER_TOKEN` has a development default, like `INGEST_TOKEN`, but only with dev login. With OIDC on, `INSTALLER_TOKENS` or
  `INSTALLER_TOKEN`, and `INGEST_TOKENS` (one credential per tenant), are required and must not be empty or the dev values
  (`dev-installer`, `dev-ingest`): the API refuses to start.
- **The servers of all tenants of a machine are on one network**, so one tenant's server can reach another's. An entry that several
  tenants use, and that gives anything away, should have `"auth": "oidc"`: it then refuses the other's calls.
- **A server's secrets are in its container's environment**, where whoever may use Docker on the machine can read them.
- A server can change behaviour without changing its schema or version. For a hosted server this is up to its
  publisher, at any time.
- The generic worker serves catalog servers for its own tenant only (`TENANT`), like everything else it serves.
