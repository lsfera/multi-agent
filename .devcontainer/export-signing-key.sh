#!/usr/bin/env bash
# Runs on the HOST (initializeCommand). If git there signs with SSH, copy the PUBLIC signing key
# into .devcontainer/.signing-key.pub (gitignored) so the container can ask the forwarded SSH agent
# for that exact key. Never fails: without SSH signing the container still has to start.
out="$(dirname "$0")/.signing-key.pub"
rm -f "$out"
[ "$(git config --get gpg.format)" = ssh ] || exit 0
key="$(git config --get user.signingkey)" || exit 0
case "$key" in
  key::*) pub="${key#key::}" ;;
  ssh-*) pub="$key" ;;
  *)
    key="$(git config --type=path --get user.signingkey)"
    case "$key" in *.pub) ;; *) key="$key.pub" ;; esac # only ever read the public half
    pub="$(cat "$key" 2>/dev/null)"
    ;;
esac
case "$pub" in
  ssh-* | ecdsa-* | sk-*) printf '%s\n' "$pub" > "$out" ;;
  *) echo "export-signing-key: no public key for user.signingkey; commit signing will not work in the container" >&2 ;;
esac
exit 0
