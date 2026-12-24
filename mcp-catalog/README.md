# MCP catalog

Reviewed MCP servers, one folder per entry (`<id>/entry.json`, `manifest.json`, the server's configuration and an
optional `seed.sql`). One ships today: `deepwiki`, hosted by its publisher. `pnpm --filter @agent-platform/installer mcp-catalog add <id>` drafts one;
review and pin it before installing, and say what it may reach. See [docs/mcp.md](../docs/mcp.md).

Only folders are entries: this file is not one. Tests use their own entry, `packages/testing/catalog`.
