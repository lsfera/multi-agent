#!/usr/bin/env bash
# Makes a copy of the database of an installation on machines of one's own (docs/hosts.md) and brings it here, for the day
# they are lost: the ones of each night stay on them.
#
#   backup.sh <folder> <where to>       the folder that release.sh takes, and a folder for the copy
set -euo pipefail
umask 077
usage="usage: backup.sh <folder> <where to>"
here=$(cd "$(dirname "$0")" && pwd)
folder=$(cd "${1:?$usage}" && pwd)
to=${2:?$usage}
# shellcheck source=deploy/hosts/common.sh
. "$here/common.sh"
[ "$one" = yes ] || [ "$clusters" = yes ] || fail "neither machine.env nor CLUSTERS=on in $folder: the database is not on its machines"
mkdir -p "$to"

# Any machine will do: each has a whole copy.
from=("$machine")
[ "$one" = yes ] || from=("${control[@]}")
found=no
for h in "${from[@]}"; do
  use "$h"
  if healthy postgres; then found=yes; break; fi
done
# With most machines lost none is well, as nobody can say who writes. The one that is left has a copy all the same.
if [ $found = no ]; then
  for h in "${from[@]}"; do
    use "$h"
    if docker exec platform-base-postgres-1 pg_isready -q -h /var/run/postgresql 2>/dev/null; then found=yes; break; fi
  done
  [ $found = no ] || echo "backup.sh: $(basename "$h" .env) is alone: what was written last may not have reached it" >&2
fi
[ $found = yes ] || fail "no machine has a Postgres that answers"
if [ "$one" = no ]; then MACHINE=$(basename "$host" .env); export MACHINE; fi
copy_now || fail "no copy was made"
docker cp --quiet "platform-base-backup-1:/var/lib/postgresql/data/$copied" "$to/.$copied"
gzip --test "$to/.$copied"
mv "$to/.$copied" "$to/$copied"
echo "$to/$copied"
