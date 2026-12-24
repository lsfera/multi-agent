#!/usr/bin/env bash
# Runs on the HOST (initializeCommand). If git there signs with SSH, copy the PUBLIC signing key
# into .devcontainer/.signing-key.pub (gitignored) so the container can ask the forwarded SSH agent
# for that exact key. Never fails: without SSH signing the container still has to start. Never
# removes a key exported earlier: when none is found now, that one still works.
out="$(cd "$(dirname "$0")" && pwd)/.signing-key.pub"
say() { echo "export-signing-key: $*" >&2; }

[ "$(git config --get gpg.format)" = ssh ] || exit 0
key="$(git config --get user.signingkey)" || exit 0
case "$key" in
  key::*) pub="${key#key::}" looked="the setting itself" ;;
  ssh-*) pub="$key" looked="the setting itself" ;;
  *)
    key="$(git config --type=path --get user.signingkey)"
    # In the container git-setup.sh has pointed user.signingkey at the exported key.
    if [ "$key" = "$out" ]; then
      say "this is the container; run it on the host, from the repository folder"
      exit 0
    fi
    case "$key" in *.pub) ;; *) key="$key.pub" ;; esac # only ever read the public half
    pub="$(cat "$key" 2>/dev/null)" looked="$key"
    ;;
esac
case "$pub" in
  ssh-* | ecdsa-* | sk-*) printf '%s\n' "$pub" > "$out" ;;
  *)
    say "found no public key for user.signingkey: looked in $looked"
    if [ -f "$out" ]; then
      say "the key exported earlier stays in use"
    else
      say "commit signing will not work in the container"
    fi
    ;;
esac
exit 0
