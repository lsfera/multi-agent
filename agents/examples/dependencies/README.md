# Use case 08: reviewing an open-source library before it is adopted

An agent that checks a public GitHub repository against the company's adoption rules, and says adopt, adopt with
conditions, do not adopt, or needs a human. It shows three things at once, with no code of its own:

- **A hosted MCP server from the catalog.** [`mcp-catalog/deepwiki`](../../../mcp-catalog/deepwiki) is a server someone
  else runs (DeepWiki, no key, nothing to install). Its entry is reviewed in git: the address, the two tools offered of
  its three (the third would return a whole wiki), a digest of each tool's input schema, and an assessment that says
  what it does not cover. A tenant administrator grants it in the console under **Catalog**, and the worker checks the
  server against that review each time it connects.
- **A skill.** [`dependency-review`](../../../tenants/acme/skills/dependency-review/SKILL.md) holds the rules (licences, upkeep,
  weight, never a verdict on what was not found). The agent reads it before it decides, and the rules are in its prompt
  only then.
- **A job.** [`dependency-review`](../../../tenants/acme/jobs/dependency-review.job.json) is started by hand with a repository in its
  input. A manager admits its release first, as for any job.

The agent is [`dependency-advisor`](../../../tenants/acme/agents/dependency-advisor.spec.json). It only reads, and is `low_trust`: what
the server answers is generated text, and the agent is told to report it as what the documentation says.

## What goes to the server

The repository name and the questions the model writes, and nothing else. The server is public and run by someone else,
so nothing private may be in either: use this agent for open-source code, never for ours. The entry's assessment says
so, and the console shows it to whoever grants the server.

```sh
pnpm --filter @agent-platform/dependencies-example test          # offline: the entry, the spec and the skill
MCP_PUBLIC=on pnpm --filter @agent-platform/arc-mcp exec vitest run test/public.test.ts   # the real server
```

## Run it

1. Start **Stand-ins: API + Console + generic worker** in VS Code. It uses a local Ollama model, so no model key.
2. As the tenant administrator, open **Catalog** and grant **DeepWiki**. It is ready at once.
3. As the manager (Mia), open **Jobs** and admit **Dependency review**, giving the operator role the right to run it (a manager cannot give their own role that right). Then sign in as an operator (Bob or Dave) and run it. Change `repository` to another public
   repository (`owner/repo`) in a copy of the job file to try one of your own.
4. Open the run: the topics and the questions it asked, the skill it read, and the verdict with what was not found.

If the server is down or its tools change, the agent's calls fail and say so; nothing else is affected. A changed
tool is refused by the digest check, which is the point of the review.
