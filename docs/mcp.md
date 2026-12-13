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
