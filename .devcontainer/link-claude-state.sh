#!/usr/bin/env bash
# Keeps Claude Code's memory and session history for this workspace in .claude/state/ by linking
# ~/.claude/projects/<workspace> to it. Safe to run again. Credentials stay outside the repo.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
state="$root/.claude/state"
link="$HOME/.claude/projects/$(printf '%s' "$root" | sed 's/[^A-Za-z0-9]/-/g')"

mkdir -p "$state/memory" "$(dirname "$link")"
if [ -d "$link" ] && [ ! -L "$link" ]; then
  # Claude already wrote here: copy it over without replacing files the workspace has.
  cp -a --update=none "$link/." "$state/"
  rm -rf "$link"
fi
ln -sfn "$state" "$link"
