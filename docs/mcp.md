# MCP servers from the catalog (DRAFT)

Items marked [Unverified] are not confirmed.

A catalog entry turns an existing MCP server into tools a spec can list. Specs, the workflow and the tool policies do
not change.

```
 mcp-catalog/<id>/ (reviewed in git)      console: review, connect, tools, grant
   entry.json     what to run                          |
   tools.yaml     server configuration                 v
   manifest.json  what agents may see            control API (stores the grant)
   seed.sql       optional database setup              ^  polled
                                                       |
                                                 installer (Docker) --> one container per tenant, verified
                                                                              ^
                                                 worker: mcpCatalog ----------+--> ToolCatalog --> agentRun
```

## The first entry: `postgres-kb`

Google MCP Toolbox for Databases 1.20.0 (Apache-2.0), pinned by digest, serving one parameterized SQL statement as
`kb.search`. There is no free-form SQL. It connects as `mcp_reader`, which can only read one table: that role, not the
server, is what makes it read-only.

## Use it

```sh
# from the dev container (it shares the Compose network with the server)
export SECRET_KB_READER=dev-kb-reader   # these are already set in a rebuilt dev container
export MCP_OIDC_ISSUER=http://dex-mcp:5557/dex
export SECRET_MCP_POSTGRES_KB_ACME=dev-mcp-postgres-kb-acme
pnpm --filter @agent-platform/installer mcp-catalog install postgres-kb   # by hand, tenant acme
MCP_CATALOG=postgres-kb pnpm --filter @agent-platform/triage-example worker
```

Or from the console: run the control API and `pnpm --filter @agent-platform/installer serve`, sign in as a tenant
administrator, open **Catalog**, and grant the server. Start the worker with `MCP_CATALOG=granted`. A worker reads grants
at startup: restart it after a new grant.

A worker or control API that is not on the Compose network needs a published port:
`mcp-catalog install postgres-kb --publish 5055` (bound to 127.0.0.1), then `MCP_URL=http://localhost:5055/mcp`.

## Authentication

An entry with `"auth": "oidc"` (`postgres-kb`) takes only bearer tokens from the issuer in `MCP_OIDC_ISSUER`. The
platform gets them with the client credentials grant and renews them before they run out.

- One client per tenant and server, named like the container (`mcp-postgres-kb-acme`). Its name is the audience, so one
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

`packages/arc-mcp/src/rest` offers chosen `GET` operations of an API as MCP tools.

- `readOpenApi` reads an OpenAPI 3.x JSON document. Operations that cannot be offered say why: not `GET`, a required
  header or cookie parameter, a non-scalar required parameter, a reference outside the document.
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
describe and classify each, choose the key, save. The control API reads the document again on save, so paths and
parameters come from it and only the description and classification from the console. The secret must be listed for the
host (`docs/config-scopes.md`). The key is stored with the integration: one per integration and tenant.

Not built yet: a test call, editing a saved integration, installing its server, and giving it to agents. Whoever sends
the key at run time has to check the host list again. Whether jobs get their own key is undecided.

### Try it with a local model

`agents/examples/parcels` adds an invented API as an integration (the same request the wizard sends), runs its server and
one agent run through the real workflow and policy. With [Ollama](https://ollama.com) on the host:

```sh
OLLAMA_MODEL=qwen3-coder:30b pnpm --filter @agent-platform/parcels-example ask "Which parcels to Naples are lost?"
OLLAMA_MODEL=qwen3-coder:30b pnpm --filter @agent-platform/parcels-example test
```

`OLLAMA_URL` defaults to `http://host.docker.internal:11434`. The model must support tools. Without `OLLAMA_MODEL` the
test uses a scripted model only. The example wires the integration to the agent itself: the platform's workers cannot yet.

## Stdio

The adapter also speaks stdio (tested against a test server; no catalog entry uses it). No shell is involved and the
child gets the SDK's safe environment plus the manifest's secrets, not ours. It still runs as the worker's user with its
files and network, so use it for reviewed servers only.

## Gaps

- An entry without `auth` has an open endpoint. Traffic, tokens and client secrets included, is plain HTTP locally.
- Secrets are visible to whoever can run `docker inspect`.
- Local Docker only; no cloud deployment.
- No write tools: MCP has no standard way to pass an idempotency key.
- `INSTALLER_TOKEN` has a development default, like `INGEST_TOKEN`.
- A manifest change does not make job admissions stale (`specHash` covers the spec only).
- A server can change behaviour without changing its schema or version.
- A running worker does not pick up new grants.
