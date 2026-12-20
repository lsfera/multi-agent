# Test catalog

A catalog entry for tests only (`testCatalogRoot`): the installer, grants and the console's catalog page need one, and
the repository's own `mcp-catalog/` ships only a hosted one. `fake-kb` is a real, reviewed entry (Google MCP Toolbox, pinned by
digest), but tests never pull its image: the installer's tests run a stand-in for Docker.
