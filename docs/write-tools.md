# Write a tool of your own

An agent's tools are usually no code at all: operations of an API ([write-agents-with-ai.md](write-agents-with-ai.md)),
queries of a database ([database.md](database.md)) or a reviewed server of the catalog ([mcp.md](mcp.md)). When none of
these does it, write one: a function, in a small server, in a container image. It can be in **any language**, and there is
a starter in **Python**.

Why it is built this way, and what comes next, is in [mcp-tools-plan.md](mcp-tools-plan.md).

## In five steps

You need Docker and this repository (`pnpm install`), and not Python.

```sh
pnpm author new-tool ~/tools/net-price        # 1. a tool that already passes
#                                               2. write your function in tool.py
pnpm author draft-manifest ~/tools/net-price  # 3. manifest.json, from the running server
#                                               4. decide what is left at TODO, and give examples
pnpm author check-tool ~/tools/net-price      # 5. tried as the platform would run it
```

With Claude Code, say what you want: the skill `write-tool` ([SKILL.md](../.claude/skills/write-tool/SKILL.md)) knows
these steps, what makes a good tool, and a complete example that changes something.

| File | What it is | Whose |
| --- | --- | --- |
| `tool.py` | the functions, with typed parameters and answers | yours |
| `examples.json` | calls, and the answers they must have | yours |
| `manifest.json` | what agents may see, who may use it, whether it changes anything | drafted, then yours |
| `entry.json` | title, licence, what it may reach, settings, secrets by name | yours |
| `requirements.in` | the Python packages it needs | yours |
| `requirements.txt` | the same with every version and hash, made by the command at the top of the `Dockerfile` | made |
| `server.py`, `Dockerfile` | the network, and the check of who is calling | leave as they are |

## What the check does

It treats the image as a closed box, whatever is inside:

1. builds it and starts it with the arguments the installer uses: not root, a disk it cannot write to, limits on memory
   and processor, and a network with no way out unless `entry.json` says `open`;
2. calls it with no token, a made-up one, one that has run out, and ones of another tenant, issuer and key. Each must be
   refused;
3. connects as a worker does, which compares the server with `manifest.json`;
4. makes the calls of `examples.json` and compares the answers. A tool that writes is called only with `--writes`,
   **because it really acts**;
5. says what is wrong with all of it at once, or what the tool does, reaches and needs.

It makes its own token issuer and networks and removes them, also when you stop it. The image stays, as
`agent-platform-tool-<id>:check`, so the next check is quicker.

**It builds and runs the code in the folder.** Building is not confined: installing a package can run its code, with the
network. Do not check a tool you have not read. For the same reason an AI assistant has these commands only as commands,
which its user is asked about, and not as tools of the `agent-author` server.

A tool that needs a secret gets it as the installer would give it: `SECRET_<NAME>` in your environment, for the name in
`entry.json`.

## In another language

Keep `entry.json`, `manifest.json` and `examples.json`, and bring your own `Dockerfile` and server. It must

- speak MCP over streamable HTTP at `/mcp` on the port of `entry.json`, and keep no session;
- name itself by the `id` and `version` of `entry.json`;
- take only bearer tokens signed with a key of the issuer in `MCP_OIDC_ISSUER` (its
  `/.well-known/openid-configuration` says where the keys are), for the audience in `MCP_OIDC_AUDIENCE`, that have not run
  out, and answer 401 to anything else;
- answer with text blocks: one JSON object per row, or plain text.

The check is the same. One of its tests is a server in plain Node with no MCP library
([server.mjs](../apps/author/test/node-tool/server.mjs)).

## From a checked tool to one an agent uses

Not automatic yet (iteration M3 of the plan). By hand, for a Docker host:

1. push the image to a registry the installer can read, and note its digest;
2. make `mcp-catalog/<id>/` with `manifest.json` and `entry.json`, adding `"image": "<registry>/<name>@sha256:..."`, and
   have the folder reviewed together with the code;
3. give the tenant's client a secret at the token issuer ([mcp.md](mcp.md#authentication)), then grant the server in the
   console and name its tools in an agent.

## Limits

- 4 seconds a call, up to 30 for a read that says so; 32 KB an answer, of which a model is shown the first 6,000
  characters.
- A parameter is a text, a number or a yes or no. An answer is a text, or rows of those.
- `closed` or `open`: a tool of your own does not get the platform's network, where its database is.
- An agent learns only that a call failed, never why. What it should know has to be an answer.
- Another version of the MCP library can change the digests in `manifest.json`: draft again, and review it.
