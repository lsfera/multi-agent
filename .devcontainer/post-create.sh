#!/usr/bin/env bash
# DRAFT, untested. Installs pinned tools. Pin real versions in mise.toml before relying on this.
set -euo pipefail

# mise manages tool versions (node, pnpm, just, kubectl, helm, k3d, opentofu ...)
# [Unverified] pin: prefer a pinned mise release over piping the installer
curl -fsSL https://mise.run | sh
export PATH="$HOME/.local/bin:$PATH"
mise trust
mise install

# Claude Code (pinned in mise.toml). Login is interactive (`claude`) or via ANTHROPIC_API_KEY
# from your host environment; nothing is baked into the image. The volume is created root-owned.
sudo chown -R "$(id -u):$(id -g)" "$HOME/.claude" 2>/dev/null || true

# rtk (rtk-ai/rtk, token-reducing CLI proxy). The official installer verifies the SHA-256 of the
# release archive. Pinned: bump RTK_VERSION deliberately. [Unverified] v0.47.0 was the newest tag found.
RTK_VERSION="${RTK_VERSION:-v0.47.0}"
if ! command -v rtk >/dev/null 2>&1; then
  RTK_VERSION="$RTK_VERSION" bash -c 'curl -fsSL "https://raw.githubusercontent.com/rtk-ai/rtk/refs/tags/${RTK_VERSION}/install.sh" | sh'
fi
# Registers the Claude Code hook (writes ~/.claude/settings.json). Non-fatal if the CLI changes.
rtk init -g || echo "rtk init -g failed; run it manually"

# TypeScript workspace
[ -f pnpm-workspace.yaml ] && mise exec -- pnpm install || true

echo "Ready. Stand-ins are already running (dev depends on them). Try: just check"
