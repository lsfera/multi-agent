# Peers

Agents elsewhere that an agent here may ask over A2A, one folder each: `peer-catalog/<id>/peer.json`, reviewed like
code. All fields are required.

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
gave us) in `apiKeys` with the host of `card`, the only place it may be sent. An agent names it in its spec (`peers`).
See `docs/jobs.md`.
