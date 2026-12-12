#!/usr/bin/env bash
# DRAFT, untested. Installs pinned tools. Pin real versions in mise.toml before relying on this.
set -euo pipefail

# mise manages tool versions (node, pnpm, just, kubectl, helm, k3d, opentofu ...)
# [Unverified] pin: prefer a pinned mise release over piping the installer
curl -fsSL https://mise.run | sh
export PATH="$HOME/.local/bin:$PATH"
mise trust
mise install

# TypeScript workspace
[ -f pnpm-workspace.yaml ] && mise exec -- pnpm install || true

echo "Ready. Stand-ins are already running (dev depends on them). Try: just check"
