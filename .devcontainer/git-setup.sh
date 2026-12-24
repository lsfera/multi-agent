#!/usr/bin/env bash
# Runs in the container on attach, after the host's gitconfig has been copied in. That copy points
# user.signingkey at a host path, so repoint it at the exported public key. The private key stays on
# the host; signing goes through the forwarded SSH agent.
set -euo pipefail

# Push to GitHub over SSH: the copied gitconfig may name a host-only HTTPS credential helper.
# pushInsteadOf leaves fetches on HTTPS, and the remote in .git/config (shared with the host) as is.
git config --global "url.git@github.com:.pushInsteadOf" https://github.com/

pub="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/.signing-key.pub"
[ -f "$pub" ] || exit 0
# An exported key stays when the host stops signing with SSH, and must not replace a GPG one.
[ "$(git config --get gpg.format)" = ssh ] || exit 0

git config --global user.signingkey "$pub"
# -F: match the key type and body, ignoring the comment.
if ! ssh-add -L 2>/dev/null | grep -qF "$(cut -d' ' -f1,2 "$pub")"; then
  echo "git-setup: the SSH agent does not hold your signing key. On the host run: ssh-add <signing key>" >&2
fi
