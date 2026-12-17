#!/usr/bin/env bash
# DRAFT, untested. Installs pinned tools. Pin real versions in mise.toml before relying on this.
set -euo pipefail

# mise manages tool versions (node, pnpm, just, kubectl, helm, k3d, opentofu ...)
# [Unverified] pin: prefer a pinned mise release over piping the installer
# Name lookups can fail in the first seconds of a new container: retry every download.
fetch() { curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors "$1"; }
export -f fetch
export PATH="$HOME/.local/bin:$PATH"
if ! command -v mise >/dev/null 2>&1; then
  fetch https://mise.run | sh
fi
mise trust
mise install

# Claude Code (pinned in mise.toml). Its settings, hooks and instructions are in the repo (.claude/,
# CLAUDE.md) because the host is ephemeral. Memory and history are linked into .claude/state/
# (link-claude-state.sh). The rest of ~/.claude is not kept: log in again with
# `claude`, or provide ANTHROPIC_API_KEY. Never commit credentials.

# rtk (rtk-ai/rtk, token-reducing CLI proxy). The official installer verifies the SHA-256 of the
# release archive. Pinned: bump RTK_VERSION deliberately. [Unverified] v0.47.0 was the newest tag found.
RTK_VERSION="${RTK_VERSION:-v0.47.0}"
if ! command -v rtk >/dev/null 2>&1; then
  RTK_VERSION="$RTK_VERSION" bash -c 'set -o pipefail; fetch "https://raw.githubusercontent.com/rtk-ai/rtk/refs/tags/${RTK_VERSION}/install.sh" | sh'
fi
# The Claude Code hook for rtk is committed in .claude/settings.json; do not run `rtk init -g`.

# TypeScript workspace
if [ -f pnpm-workspace.yaml ]; then mise exec -- pnpm install; fi

echo "Ready. Stand-ins are already running (dev depends on them). Try: just check"
