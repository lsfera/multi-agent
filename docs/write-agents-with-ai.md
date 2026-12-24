# Write agents with an AI assistant

An agent here is data: a folder of JSON and Markdown, called a pack ([packs/README.md](../packs/README.md)). An assistant
such as Claude Code can write one well if it knows how a good one is made and can check its work. The **author's kit**
gives it both. You can also use the kit by hand.

## With Claude Code

Open this repository in Claude Code. Two files set it up, with nothing to install beyond `pnpm install`:

- the skill `write-agent` ([SKILL.md](../.claude/skills/write-agent/SKILL.md)): how to work, a complete example, and what
  usually goes wrong. It is read when you ask for an agent, or when you type `/write-agent`;
- the MCP server `agent-author` ([.mcp.json](../.mcp.json)): the tools below. Claude Code asks once whether to trust it.

Then say what you want, with the API's OpenAPI document at hand:

> Write an agent that looks at our stock every morning and orders what runs low. The API is described in
> ~/stock-openapi.json. Ask me before you invent a rule.

## With another assistant

Any MCP client can start the server from a clone of this repository. Most take these lines, with the clone's own path:

```json
{
  "mcpServers": {
    "agent-author": {
      "command": "pnpm",
      "args": ["--silent", "--dir", "/path/to/agent-platform", "author", "mcp"]
    }
  }
}
```

Where pnpm comes from mise, as in this repository's devcontainer, the client may not find it: use the command `mise` with
`["-C", "/path/to/agent-platform", "exec", "--", "pnpm", "--silent", "author", "mcp"]`.

The first tool, `how_to_write_an_agent`, returns the text of the skill, so an assistant that knows nothing of skills is
told the same. Give it absolute paths: a relative one starts from wherever the client started the server.

## By hand

| Command | MCP tool | What it does |
| --- | --- | --- |
| `pnpm author new <folder>` | `new_pack` | starts a pack that is sound and runs, with no key |
| `pnpm author check <folder>` | `check_pack` | every problem at once, or what the pack does and needs |
| `pnpm author api <document>` | `read_api` | which operations of an OpenAPI document can be tools, and what they take |
| `pnpm author add-api <folder> <id> <document> --operation <id>` | `add_api` | writes the pack's two files for an API, with only the part of the document it needs |
| `pnpm author format <part>` | `format` | the format of one kind of file, as JSON Schema |
| `pnpm author zip <folder>` | `zip_pack` | one file, to upload on the console's Packs page |
| `pnpm author guide` | `how_to_write_an_agent` | the guidance |

`check` is worth reading even when all is well. It says what each agent reads and changes, what a person approves and
sees as the amount, and which secrets the tenant must have: compare that with what you meant.

## A tool of your own

When no API, database or catalog server gives an agent what it needs, the kit also starts and checks a tool in Python:
[write-tools.md](write-tools.md).

## What the kit does not do

For an agent, it reads and writes the folders it is given. It calls no platform and no API, holds no key and installs
nothing. A
finished pack goes the usual way: a tenant administrator uploads it (or it is reviewed in git), previews and installs it
and tries the agent, and a manager admits its job. So an assistant's mistake is caught by the check, by the preview or by
a person, before the agent runs for anyone.

**Read what an assistant wrote as you would a colleague's change.** The check says that a pack is sound, not that it is
right: instructions, rules and amounts are yours to judge.

## Why it is built this way

**Are the formats stable enough to build on?** Yes, as a beta. The five an author writes (pack, agent, job, skill and API)
are `v1beta1` since 2026-12-24: their schemas are published, what is right in that version stays right in it, and a later
version may ask for changes ([author-formats.md](author-formats.md)). They are not `v1`: the pack is new, of 2026-12-23, and
we know of no pack from outside this repository that has used them.

So the kit keeps no rule of its own. It checks with the code the control API reads packs with
(`@agent-platform/control-api/authoring`), makes the formats from the same schemas, and its tests build the skill's
example and check it. A format that changes changes the kit with it, or fails its tests.

**A skill, an MCP server, or both?** Both, from one source.

| | For | Against |
| --- | --- | --- |
| Skill only | nothing runs; teaches judgement | cannot check anything, falls behind the code, read by Claude only |
| MCP only | checks with the real rules, any client | tools with no idea of what makes a good agent |
| Both (chosen) | the server also serves the skill's text | two files to set up; both need a clone of this repository |

[Unverified] No measure yet of how much better an assistant's agents are with the kit than without it.

**Not done, on purpose:**

- **No published package.** The kit runs from a clone. The formats now have a version, so a package for authors outside this
  repository is possible; it is not built.
- **No trial run.** The kit cannot say whether an agent is any good. A command that uploads a pack to a development
  platform and tries its agent there would; it needs a sign-in and a running model.
