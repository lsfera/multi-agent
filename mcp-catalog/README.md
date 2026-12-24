# MCP catalog

Reviewed MCP servers, one folder per entry (`<id>/entry.json`, `manifest.json`, the server's configuration and an
optional `seed.sql`). Two ship today: `deepwiki`, hosted by its publisher, and `due-date`, a tool of our own
that is installed ([its source](../tools/due-date/tool.py)). An entry of our own is written by `pnpm author pin-tool`
([docs/write-tools.md](../docs/write-tools.md)), and never by hand. For another server,
`pnpm --filter @agent-platform/installer mcp-catalog add <id>` drafts one; review and pin it before installing, and say
what it may reach. See [docs/mcp.md](../docs/mcp.md).

Only folders are entries: this file is not one. Tests use their own entry, `packages/testing/catalog`.
