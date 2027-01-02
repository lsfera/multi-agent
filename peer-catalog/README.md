# Peers

Agents elsewhere that an agent here may ask over A2A, one folder each: `peer-catalog/<id>/peer.json`, reviewed like
code. All fields are required but `secret`. A tenant admin also adds such agents in the console, for their own tenant
(`docs/jobs.md`, "Asking a peer").

```json
{
  "id": "stock",
  "card": "https://stock.example.com/a2a/stock-check/.well-known/agent-card.json",
  "skill": "stock-check",
  "secret": "a2a-acme-stock",
  "description": "Says what is in stock for a product code.",
  "classification": "internal",
  "capability": "stock.ask",
  "timeoutSeconds": 3600
}
```

A tenant gets a peer in `config/scopes.json`: its id in `peers`, and its `secret` (the bearer token the other side
gave us) in `apiKeys` with the host of `card`, the only place it may be sent. Without a `secret` it is asked without a
token. An agent names it in its spec (`peers`). See `docs/jobs.md`.

## Public agents to try

Two open-source agents that other people run, tried on 2027-01-01. Neither wants an account, and both ignore a token:
each entry names a secret all the same, so any word does. What is asked leaves the platform, so send only public things.
Either may change or disappear.

| Peer | What it does | Job of `acme` | To know |
|---|---|---|---|
| `steward` ([source](https://github.com/mattpyle/mattpyle.com-website), MIT) | a model checks a public website for AI agents, as a task that takes some seconds | `site-check` | its source allows 3 conversations a day for each caller, 20 for all; a question back ends our run `escalated` |
| `pnpm-docs` ([source](https://github.com/pnpm/pnpm.io), MIT) | finds and gives pages of pnpm's documentation, at once and with no model | `pnpm-question` | takes a setting, a command or a page id, no questions; our agent sees the first 6000 characters of a page, so a long one (most settings) may not show the answer |

Give the worker the two secrets, `SECRET_A2A_ACME_STEWARD=public` and `SECRET_A2A_ACME_PNPM_DOCS=public`, admit the job
as Mia and run it as Bob. The agents' model is a local one (Ollama).
