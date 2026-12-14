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
  worker["Worker: mcpCatalog"]
  entry -. reviewed in .-> console
  entry -. what to run .-> installer
  console --> api
  installer -- polls --> api
  installer --> container
  worker --> container
  worker --> tools["ToolCatalog"] --> run["agentRun"]
```

## Entries

`mcp-catalog/` ships no entry. The first one, a Postgres knowledge base, was removed (Luca, 2026-12-14: not useful).
`pnpm --filter @agent-platform/installer mcp-catalog add <id>` drafts an entry; review it and pin the image by digest
before installing. Only folders are entries: `mcp-catalog/README.md` is not one.

Tests use their own entry, `fake-kb` in `packages/testing/catalog` (`testCatalogRoot`): the installer, the daemon and
the console's catalog page (the browser test sets `CATALOG_DIR`) need one. Its image is never pulled: the installer's
tests run a stand-in for Docker. No test installs a real server any more, so the Docker path is not covered in CI.

## Use it

```sh
# from the dev container (it shares the Compose network with the server)
export MCP_OIDC_ISSUER=http://dex-mcp:5557/dex   # already set in a rebuilt dev container
export SECRET_MCP_<ID>_ACME=...                  # the server's Dex client secret for tenant acme (below)
pnpm --filter @agent-platform/installer mcp-catalog install <id>   # by hand, tenant acme
MCP_CATALOG=<id> pnpm --filter @agent-platform/triage-example worker
```

Or from the console: run the control API and `pnpm --filter @agent-platform/installer serve`, sign in as a tenant
administrator, open **Catalog**, and grant the server. Start the worker with `MCP_CATALOG=granted`. A worker reads grants
at startup: restart it after a new grant.

A worker or control API that is not on the Compose network needs a published port:
`mcp-catalog install <id> --publish 5055` (bound to 127.0.0.1), then `MCP_URL=http://localhost:5055/mcp`.

## Authentication

An entry with `"auth": "oidc"` takes only bearer tokens from the issuer in `MCP_OIDC_ISSUER`. The
platform gets them with the client credentials grant and renews them before they run out.

- One client per tenant and server, named like the container (`mcp-<id>-acme`). Its name is the audience, so one
  tenant's token is refused by another's server. Its secret comes from the `SecretStore` under the same name.
- The worker, installer and control API need `MCP_OIDC_ISSUER` and the client secrets; the server container gets only
  the issuer and audience. Without them nothing is installed or connected.
  The installer asks for a token before it changes anything, so an issuer that is down or does not know the client is
  named as the failure.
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
| Loading an entry | Strict decoding, image has a digest, no write tools |
| Granting | The reviewed entry is still the current one, tools are its own, secrets are bound, Cedar `plugins/grant` |
| Installing | The installer's own catalog has the granted hash; containers it did not create are never touched |
| Connecting | Server name and version, tool present, input schema digest, parameters compatible |
| Calling | Tenant has an installation, 4 s timeout, only declared result fields, 32 KB cap, errors carry a code only |

Descriptions and policy attributes come from the manifest. The server's own text never reaches the model's tool list.

## Add a server

`mcp-catalog add <id> [--registry <name>]` drafts `entry.json`; the registry is a preview API and its entries carry no
digest, so pin the image yourself. Install, then `mcp-catalog inspect <id>` prints the input schemas and digests for
`manifest.json`. Review the folder in a pull request.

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

Not built yet: a test call, editing a saved integration, and installing its server apart from the worker (the
`rest-server` command above serves one integration from a file; nothing yet feeds it the saved ones). Whether jobs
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

- An entry without `auth` has an open endpoint. Traffic, tokens and client secrets included, is plain HTTP locally.
- Secrets are visible to whoever can run `docker inspect`.
- Local Docker only; no cloud deployment.
- Catalog servers have no write tools: MCP has no standard way to pass an idempotency key. Our own REST server takes it
  in a header.
- `INSTALLER_TOKEN` has a development default, like `INGEST_TOKEN`, but only with dev login. With OIDC on, both are required and must not be empty or the dev values (`dev-installer`, `dev-ingest`): the API refuses to start.
- A manifest change does not make job admissions stale (`specHash` covers the spec only).
- A server can change behaviour without changing its schema or version.
- A running worker does not pick up new grants.
