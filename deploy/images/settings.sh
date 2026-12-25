#!/bin/sh
# Puts the settings that come in as a tar in place of those on the volume at /shared, which a container reads as its
# /settings. deploy/hosts/release.sh runs it. Each file is replaced whole, as the container may be reading it: it takes up a
# renewed secret while it runs. Says the hash of all but the secrets: a container needs replacing when that changes.
set -eu
umask 077
cd /shared
rm -rf .next
mkdir .next
tar -x -o -C .next
(cd .next && find . -type f) > /tmp/new
while read -r file; do
  mkdir -p "${file%/*}"
  mv -f ".next/$file" "$file"
done < /tmp/new
rm -rf .next
find . -type f | grep -vxFf /tmp/new | while read -r file; do rm -f "$file"; done
find . -mindepth 1 -depth -type d -empty -delete   # a tenant that is gone is told by its folder
find . -type f ! -path '*/secrets/*' | sort | tr '\n' '\0' | xargs -0 -r sha256sum | sha256sum | cut -c1-16
